import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../generated/prisma';
import { MAX_PIPELINE_ATTEMPTS } from '../src/ai/summary/pipeline-error';
import { PrismaPipelineStore } from '../src/ai-summaries/pipeline-store';
import type { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import type { PrismaService } from '../src/prisma/prisma.service';

/**
 * ENG-214 — `claim` de la cola del pipeline contra un Postgres real.
 *
 * Es SQL crudo: el intento se cuenta al tomar el trabajo, y un trabajo cuya
 * corrida murió sin llegar a `fail` no se retoma para siempre.
 */
describe('Cola del pipeline de IA: claim (integration)', () => {
  const prisma = new PrismaClient();
  const store = new PrismaPipelineStore(
    prisma as unknown as PrismaService,
    {} as ClinicalDataCipher,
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
    await prisma.consultation.deleteMany({ where: { appointment } });
    await prisma.appointment.deleteMany({ where: appointment });
    await prisma.patient.deleteMany({ where: { profile_id: patientId } });
    await prisma.professional.deleteMany({
      where: { profile_id: professionalId },
    });
    await prisma.profile.deleteMany({ where: { id: { in: profiles } } });
    await prisma.$disconnect();
  });

  async function summary(data: {
    pipeline_status: 'EN_COLA' | 'PROCESANDO';
    attempts: number;
    locked_until?: Date | null;
  }) {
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
      data: { appointment_id: appointment.id },
    });
    const row = await prisma.consultationSummary.create({
      data: {
        consultation_id: consultation.id,
        next_attempt_at: new Date(NOW.getTime() - MINUTE),
        ...data,
      },
    });
    return row.id;
  }

  it('test_should_count_attempt_given_job_claimed', async () => {
    const id = await summary({ pipeline_status: 'EN_COLA', attempts: 0 });

    const jobs = await store.claim(10, NOW);

    const job = jobs.find((j) => j.id === id);
    expect(job?.attempts).toBe(1);
    const row = await prisma.consultationSummary.findUniqueOrThrow({
      where: { id },
    });
    expect(row.pipeline_status).toBe('PROCESANDO');
    expect(row.attempts).toBe(1);
  });

  it('test_should_retake_job_given_run_died_with_attempts_left', async () => {
    const id = await summary({
      pipeline_status: 'PROCESANDO',
      attempts: 2,
      locked_until: new Date(NOW.getTime() - MINUTE),
    });

    const jobs = await store.claim(10, NOW);

    expect(jobs.find((j) => j.id === id)?.attempts).toBe(3);
  });

  it('test_should_leave_error_given_run_died_on_last_attempt', async () => {
    const id = await summary({
      pipeline_status: 'PROCESANDO',
      attempts: MAX_PIPELINE_ATTEMPTS,
      locked_until: new Date(NOW.getTime() - MINUTE),
    });

    const jobs = await store.claim(10, NOW);

    expect(jobs.map((j) => j.id)).not.toContain(id);
    const row = await prisma.consultationSummary.findUniqueOrThrow({
      where: { id },
    });
    expect(row.pipeline_status).toBe('ERROR');
    expect(row.last_error).toBe('INTERNO');
    expect(row.locked_until).toBeNull();
  });

  it('test_should_not_count_attempt_again_given_job_failed', async () => {
    const id = await summary({ pipeline_status: 'EN_COLA', attempts: 0 });
    const job = (await store.claim(10, NOW)).find((j) => j.id === id)!;

    await store.fail(job, 'TRANSCRIPCION_FALLO', NOW, NOW);

    const row = await prisma.consultationSummary.findUniqueOrThrow({
      where: { id },
    });
    expect(row.attempts).toBe(1);
    expect(row.pipeline_status).toBe('EN_COLA');
  });

  it('test_should_not_take_job_given_lock_still_valid', async () => {
    const id = await summary({
      pipeline_status: 'PROCESANDO',
      attempts: MAX_PIPELINE_ATTEMPTS,
      locked_until: new Date(NOW.getTime() + MINUTE),
    });

    const jobs = await store.claim(10, NOW);

    expect(jobs.map((j) => j.id)).not.toContain(id);
    const row = await prisma.consultationSummary.findUniqueOrThrow({
      where: { id },
    });
    expect(row.pipeline_status).toBe('PROCESANDO');
  });
});
