/**
 * ENG-214 — La cola del pipeline de IA en Postgres (ADR-020, punto 10).
 *
 * La cola es `consultation_summaries`: una fila por consulta grabada. El
 * pipeline la usa desde GitHub Actions (`ai-pipeline/run-summaries.ts`), fuera
 * de Nest, por eso esta clase recibe sus piezas por constructor y no usa
 * decoradores.
 *
 * - **Tomar trabajos:** `FOR UPDATE SKIP LOCKED`, así dos corridas a la vez no
 *   procesan el mismo. El trabajo queda `PROCESANDO` con un lock que vence: si la
 *   corrida muere a la mitad, la próxima lo retoma.
 * - **El intento se cuenta al tomarlo**, no al fallar. Si la corrida muere sin
 *   llegar a `fail` (timeout del workflow, falta de memoria), el intento igual
 *   cuenta, y un trabajo que siempre la tumba termina en `ERROR` en vez de
 *   volver a mandar el audio al proveedor para siempre.
 * - **Todo lo que se guarda va cifrado** con la DEK del paciente, atado a su fila
 *   (AAD): la transcripción y el borrador.
 * - **Auditoría:** cada llamada a un proveedor deja una fila en `audit_logs`,
 *   con metadatos y sin contenido.
 */
import { Prisma } from '../../generated/prisma/client';
import type { KnownIdentities } from '../ai/pseudonymization/pseudonymizer';
import {
  MAX_PIPELINE_ATTEMPTS,
  PipelineError,
  type PipelineErrorCode,
} from '../ai/summary/pipeline-error';
import type { SummaryDraft } from '../ai/summary/summary-draft';
import type {
  PipelineJob,
  PipelineStore,
} from '../ai/summary/summary-pipeline';
import { parseTranscript, type Transcript } from '../ai/summary/transcript';
import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import type { FieldLocation } from '../common/crypto/data-encryption';
import type { PrismaService } from '../prisma/prisma.service';

/** Cuánto dura el lock de un trabajo tomado. Una consulta de 30 min tarda ~2. */
export const PIPELINE_LOCK_MINUTES = 15;

export function transcriptAt(summaryId: string): FieldLocation {
  return {
    table: 'consultation_summaries',
    rowId: summaryId,
    field: 'transcript',
  };
}

export function summaryContentAt(summaryId: string): FieldLocation {
  return {
    table: 'consultation_summaries',
    rowId: summaryId,
    field: 'summary_content',
  };
}

interface ClaimedRow {
  id: string;
  consultation_id: string;
  attempts: number;
  has_transcript: boolean;
}

export class PrismaPipelineStore implements PipelineStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: ClinicalDataCipher,
  ) {}

  async claim(limit: number, now: Date): Promise<PipelineJob[]> {
    const lockedUntil = new Date(
      now.getTime() + PIPELINE_LOCK_MINUTES * 60_000,
    );
    // `PROCESANDO` con el lock vencido es una corrida que murió. Si ya gastó
    // todos sus intentos, queda en ERROR para el profesional; si no, se retoma.
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE consultation_summaries
         SET pipeline_status = 'ERROR'::summary_pipeline_status,
             last_error = 'INTERNO',
             locked_until = NULL,
             updated_at = ${now}
       WHERE pipeline_status = 'PROCESANDO'::summary_pipeline_status
         AND locked_until < ${now}
         AND attempts >= ${MAX_PIPELINE_ATTEMPTS}
    `);
    const rows = await this.prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
      UPDATE consultation_summaries AS s
         SET pipeline_status = 'PROCESANDO'::summary_pipeline_status,
             attempts = s.attempts + 1,
             locked_until = ${lockedUntil},
             updated_at = ${now}
       WHERE s.id IN (
         SELECT id
           FROM consultation_summaries
          WHERE pipeline_status IN ('EN_COLA'::summary_pipeline_status, 'PROCESANDO'::summary_pipeline_status)
            AND next_attempt_at <= ${now}
            AND (locked_until IS NULL OR locked_until < ${now})
          ORDER BY next_attempt_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING s.id, s.consultation_id, s.attempts, (s.transcript IS NOT NULL) AS has_transcript
    `);
    if (rows.length === 0) return [];

    const consultations = await this.prisma.consultation.findMany({
      where: { id: { in: rows.map((row) => row.consultation_id) } },
      select: { id: true, appointment: { select: { patient_id: true } } },
    });
    const patientOf = new Map(
      consultations.map((c) => [c.id, c.appointment.patient_id]),
    );

    return rows.map((row) => ({
      id: row.id,
      consultationId: row.consultation_id,
      patientId: patientOf.get(row.consultation_id)!,
      attempts: row.attempts,
      hasTranscript: row.has_transcript,
    }));
  }

  async loadTranscript(job: PipelineJob): Promise<Transcript> {
    const row = await this.prisma.consultationSummary.findUniqueOrThrow({
      where: { id: job.id },
      select: { transcript: true },
    });
    const openValue = await this.cipher.openerFor(job.patientId);
    const transcript = parseTranscript(
      openValue(transcriptAt(job.id), row.transcript),
    );
    if (!transcript) {
      throw new PipelineError(
        'INTERNO',
        false,
        'transcripción guardada ilegible',
      );
    }
    return transcript;
  }

  async saveTranscript(
    job: PipelineJob,
    transcript: Transcript,
    now: Date,
  ): Promise<void> {
    const sealed = await this.cipher.sealJson(
      job.patientId,
      transcriptAt(job.id),
      transcript,
    );
    await this.prisma.consultationSummary.update({
      where: { id: job.id },
      data: { transcript: sealed as Prisma.InputJsonValue, updated_at: now },
    });
  }

  async knownIdentities(job: PipelineJob): Promise<KnownIdentities> {
    const consultation = await this.prisma.consultation.findUniqueOrThrow({
      where: { id: job.consultationId },
      select: {
        appointment: {
          select: {
            patient: {
              select: {
                first_name: true,
                last_name: true,
                dni: true,
                phone: true,
                address: true,
                profile: { select: { email: true } },
              },
            },
            professional: {
              select: {
                first_name: true,
                last_name: true,
                license_number: true,
                profile: { select: { email: true } },
              },
            },
          },
        },
      },
    });
    const { patient, professional } = consultation.appointment;
    return {
      patient: {
        firstName: patient.first_name,
        lastName: patient.last_name,
        dni: patient.dni,
        phone: patient.phone,
        address: patient.address,
        email: patient.profile.email,
      },
      professional: {
        firstName: professional.first_name,
        lastName: professional.last_name,
        licenseNumber: professional.license_number,
        email: professional.profile.email,
      },
    };
  }

  async saveSummary(
    job: PipelineJob,
    draft: SummaryDraft,
    now: Date,
  ): Promise<void> {
    const sealed = await this.cipher.sealJson(
      job.patientId,
      summaryContentAt(job.id),
      draft,
    );
    const consultation = await this.prisma.consultation.findUniqueOrThrow({
      where: { id: job.consultationId },
      select: {
        appointment_id: true,
        appointment: {
          select: {
            professional_id: true,
            scheduled_at: true,
            patient: { select: { first_name: true, last_name: true } },
          },
        },
      },
    });
    const { appointment } = consultation;

    await this.prisma.$transaction([
      this.prisma.consultationSummary.update({
        where: { id: job.id },
        data: {
          summary_content: sealed as Prisma.InputJsonValue,
          pipeline_status: 'LISTO',
          status: 'PENDIENTE_VALIDACION',
          generated_at: now,
          last_error: null,
          locked_until: null,
          updated_at: now,
        },
      }),
      // El aviso al profesional (criterio de ENG-214). Upsert: si reintentó a
      // mano después de un error, el aviso vuelve a quedar sin leer.
      this.prisma.notification.upsert({
        where: {
          appointment_id_type_channel: {
            appointment_id: consultation.appointment_id,
            type: 'RESUMEN_IA_LISTO',
            channel: 'IN_APP',
          },
        },
        create: {
          user_id: appointment.professional_id,
          appointment_id: consultation.appointment_id,
          type: 'RESUMEN_IA_LISTO',
          channel: 'IN_APP',
          sent_at: now,
          created_at: now,
          payload: {
            appointmentId: consultation.appointment_id,
            consultationId: job.consultationId,
            patient:
              `${appointment.patient.first_name} ${appointment.patient.last_name}`.trim(),
            scheduledAt: appointment.scheduled_at.toISOString(),
          },
        },
        update: { read_at: null, sent_at: now, created_at: now },
      }),
    ]);
  }

  async fail(
    job: PipelineJob,
    code: PipelineErrorCode,
    retryAt: Date | null,
    now: Date,
  ): Promise<void> {
    await this.prisma.consultationSummary.update({
      where: { id: job.id },
      data: {
        // El intento ya se contó al tomarlo (`claim`).
        pipeline_status: retryAt ? 'EN_COLA' : 'ERROR',
        next_attempt_at: retryAt ?? now,
        last_error: code,
        locked_until: null,
        updated_at: now,
      },
    });
  }

  async audit(
    job: PipelineJob,
    action: 'AI_TRANSCRIPTION_CALL' | 'AI_SUMMARY_CALL',
    metadata: Record<string, string | number | boolean>,
  ): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        // Lo hace el sistema, no una persona.
        actor_id: null,
        action,
        resource_type: 'consultation_summaries',
        resource_id: job.id,
        metadata,
      },
    });
  }
}
