import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../generated/prisma';
import type { AiPipelineDispatcher } from '../src/ai-summaries/ai-pipeline.dispatcher';
import {
  AiSummaryQueueService,
  ENQUEUE_GRACE_MS,
} from '../src/ai-summaries/ai-summary-queue.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { SupabaseService } from '../src/supabase/supabase.service';

/**
 * ENG-125 — El sweep de la cola solo encola una consulta grabada si la última
 * decisión del paciente es que sí. Es SQL crudo sobre `audit_logs`.
 */
describe('Cola del pipeline de IA: sweep y consentimiento (integration)', () => {
  const prisma = new PrismaClient();
  const service = new AiSummaryQueueService(
    prisma as unknown as PrismaService,
    {
      dispatch: jest.fn().mockResolvedValue(false),
    } as unknown as AiPipelineDispatcher,
    {} as SupabaseService,
  );

  const NOW = new Date('2026-12-10T15:00:00.000Z');
  const MINUTE = 60_000;

  const profiles: string[] = [];
  let patientId: string;
  let professionalId: string;
  let slot = 0;

  beforeAll(async () => {
    patientId = randomUUID();
    professionalId = randomUUID();
    profiles.push(patientId, professionalId);
    await prisma.profile.createMany({
      data: [
        { id: patientId, email: `p-${patientId}@test.local`, role: 'PACIENTE' },
        {
          id: professionalId,
          email: `pro-${professionalId}@test.local`,
          role: 'PROFESIONAL',
        },
      ],
    });
    await prisma.patient.create({
      data: {
        profile_id: patientId,
        first_name: 'Test',
        last_name: 'Paciente',
      },
    });
    await prisma.professional.create({
      data: {
        profile_id: professionalId,
        first_name: 'Test',
        last_name: 'Profesional',
        license_number: `MP-${professionalId.slice(0, 8)}`,
      },
    });
  });

  afterAll(async () => {
    const appointment = { patient_id: patientId };
    await prisma.consultationSummary.deleteMany({
      where: { consultation: { appointment } },
    });
    await prisma.consultationAudioChunk.deleteMany({
      where: { consultation: { appointment } },
    });
    await prisma.consultation.deleteMany({ where: { appointment } });
    await prisma.appointment.deleteMany({ where: appointment });
    await prisma.patient.deleteMany({ where: { profile_id: patientId } });
    await prisma.professional.deleteMany({
      where: { profile_id: professionalId },
    });
    await prisma.profile.deleteMany({ where: { id: { in: profiles } } });
    await prisma.$disconnect();
  });

  /** Una consulta terminada con audio y las decisiones del paciente, en orden. */
  async function recorded(decisions: ('GRANTED' | 'DECLINED')[]) {
    slot += 1;
    const appointment = await prisma.appointment.create({
      data: {
        patient_id: patientId,
        professional_id: professionalId,
        scheduled_at: new Date(NOW.getTime() - slot * 60 * MINUTE),
        duration_minutes: 30,
        price: 10000,
        status: 'COMPLETADO',
      },
    });
    const consultation = await prisma.consultation.create({
      data: {
        appointment_id: appointment.id,
        ended_at: new Date(NOW.getTime() - ENQUEUE_GRACE_MS - MINUTE),
      },
    });
    await prisma.consultationAudioChunk.create({
      data: {
        consultation_id: consultation.id,
        track: 'PROFESIONAL',
        sequence: 0,
        object_path: `${consultation.id}/PROFESIONAL/x.webm.enc`,
        size_bytes: 10,
      },
    });
    for (const [i, decision] of decisions.entries()) {
      await prisma.auditLog.create({
        data: {
          actor_id: null,
          action: `RECORDING_CONSENT_${decision}`,
          resource_type: 'appointment',
          resource_id: appointment.id,
          metadata: { version: 'v' },
          created_at: new Date(NOW.getTime() - (10 - i) * MINUTE),
        },
      });
    }
    return consultation.id;
  }

  async function queued(consultationId: string) {
    return (
      (await prisma.consultationSummary.count({
        where: { consultation_id: consultationId },
      })) > 0
    );
  }

  it('test_should_enqueue_given_patient_granted', async () => {
    const id = await recorded(['GRANTED']);

    await service.sweep(NOW);

    expect(await queued(id)).toBe(true);
  });

  it('test_should_not_enqueue_given_patient_declined_after_granting', async () => {
    const id = await recorded(['GRANTED', 'DECLINED']);

    await service.sweep(NOW);

    expect(await queued(id)).toBe(false);
  });

  it('test_should_not_enqueue_given_no_decision', async () => {
    const id = await recorded([]);

    await service.sweep(NOW);

    expect(await queued(id)).toBe(false);
  });
});
