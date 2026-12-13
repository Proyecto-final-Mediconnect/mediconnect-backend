import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import {
  CONSENT_DECLINED_ACTION,
  CONSENT_GRANTED_ACTION,
} from '../video/recording-consent';
import { AiPipelineDispatcher } from './ai-pipeline.dispatcher';
import {
  AUDIO_BUCKET,
  AUDIO_RETENTION_HOURS,
  removeChunks,
  type AudioBucket,
} from './audio-store';

/**
 * Cuánto se espera después del cierre de la consulta para encolarla: el último
 * fragmento de audio puede llegar unos segundos después de cortar.
 */
export const ENQUEUE_GRACE_MS = 2 * 60_000;

/** La transcripción vive 30 días después de validar o descartar (ADR-020, punto 7). */
export const TRANSCRIPT_RETENTION_DAYS = 30;

/**
 * Un borrador que el profesional no revisó en 30 días vence: se descarta como si
 * lo hubiera descartado él. Sin esto, la transcripción y el borrador quedarían
 * para siempre (ADR-020, punto 7, mismo plazo que después de revisarlo).
 */
export const PENDING_REVIEW_EXPIRY_DAYS = 30;

export interface QueueSweepSummary {
  /** Consultas grabadas que entraron a la cola en esta corrida. */
  enqueued: number;
  /** Si se disparó el workflow del pipeline. */
  dispatched: boolean;
}

export interface PurgeSummary {
  /** Borradores que vencieron sin revisar. */
  expiredDrafts: number;
  transcripts: number;
  audioChunks: number;
}

/**
 * ENG-214 — La cola del pipeline de IA vista desde el backend (ADR-020, puntos 7
 * y 10). El procesamiento corre en GitHub Actions; acá solo se encola, se
 * dispara y se purga.
 *
 * Encolar no depende del cierre del turno: la corrida de cada minuto busca las
 * consultas terminadas que tienen audio y todavía no tienen fila. Así no importa
 * por qué camino se cerró la consulta (el profesional, el cierre automático) y
 * ese código no se toca.
 */
@Injectable()
export class AiSummaryQueueService {
  private readonly logger = new Logger(AiSummaryQueueService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatcher: AiPipelineDispatcher,
    private readonly supabase: SupabaseService,
  ) {}

  /** Encola las consultas grabadas que terminaron y dispara si hay trabajo vencido. */
  async sweep(now: Date = new Date()): Promise<QueueSweepSummary> {
    const endedBefore = new Date(now.getTime() - ENQUEUE_GRACE_MS);
    // `ON CONFLICT DO NOTHING`: la unique de `consultation_id` hace idempotente
    // la corrida aunque el respaldo de GitHub coincida con pg_cron.
    const enqueued = await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO consultation_summaries (consultation_id, pipeline_status, next_attempt_at, created_at, updated_at)
      SELECT c.id, 'EN_COLA'::summary_pipeline_status, ${now}, ${now}, ${now}
        FROM consultations c
       WHERE c.ended_at IS NOT NULL
         AND c.ended_at <= ${endedBefore}
         AND EXISTS (SELECT 1 FROM consultation_audio_chunks a WHERE a.consultation_id = c.id)
         -- La última decisión del paciente tiene que ser que sí (ENG-125). Si
         -- revocó, no se transcribe aunque haya quedado audio. La versión no se
         -- mira: el audio se subió con el texto vigente (lo exige el upload).
         AND (SELECT l.action
                FROM audit_logs l
               WHERE l.resource_id = c.appointment_id
                 AND l.action IN (${CONSENT_GRANTED_ACTION}, ${CONSENT_DECLINED_ACTION})
               ORDER BY l.created_at DESC, l.id DESC
               LIMIT 1) = ${CONSENT_GRANTED_ACTION}
         AND NOT EXISTS (SELECT 1 FROM consultation_summaries s WHERE s.consultation_id = c.id)
      ON CONFLICT (consultation_id) DO NOTHING
    `);

    const due = await this.prisma.consultationSummary.count({
      where: {
        pipeline_status: { in: ['EN_COLA', 'PROCESANDO'] },
        next_attempt_at: { lte: now },
        OR: [{ locked_until: null }, { locked_until: { lt: now } }],
      },
    });
    // Los borradores de estudios en PDF usan el mismo workflow.
    const dueStudies = await this.prisma.studyAiDraft.count({
      where: {
        status: { in: ['EXTRAYENDO', 'GENERANDO'] },
        next_attempt_at: { lte: now },
        OR: [{ locked_until: null }, { locked_until: { lt: now } }],
      },
    });
    const dispatched =
      due + dueStudies > 0 ? await this.dispatcher.dispatch(now) : false;
    if (enqueued > 0) {
      this.logger.log(`${enqueued} consulta(s) grabada(s) en la cola de IA.`);
    }
    return { enqueued, dispatched };
  }

  /**
   * Retención (ADR-020, punto 7):
   * - el borrador que nadie revisó en 30 días vence (se descarta, con su
   *   transcripción);
   * - la transcripción, 30 días después de validar o descartar;
   * - el audio que quedó (el pipeline lo borra apenas transcribe), a las 72 h,
   *   aunque el resumen haya fallado. Sin audio ni transcripción, el
   *   profesional ya no puede reintentar (`AiSummariesService.retry`).
   */
  async purge(now: Date = new Date()): Promise<PurgeSummary> {
    const expiryCutoff = daysBefore(now, PENDING_REVIEW_EXPIRY_DAYS);
    const { count: expiredDrafts } =
      await this.prisma.consultationSummary.updateMany({
        where: {
          status: 'PENDIENTE_VALIDACION',
          pipeline_status: 'LISTO',
          OR: [
            { generated_at: { lt: expiryCutoff } },
            { generated_at: null, updated_at: { lt: expiryCutoff } },
          ],
        },
        // Sin `validated_by`: no lo descartó nadie, venció.
        data: {
          status: 'DESCARTADO',
          summary_content: Prisma.DbNull,
          transcript: Prisma.DbNull,
          transcript_deleted_at: now,
          updated_at: now,
        },
      });
    if (expiredDrafts > 0) {
      this.logger.log(
        `${expiredDrafts} resumen(es) de IA vencieron sin revisar y se descartaron.`,
      );
    }

    const transcriptCutoff = daysBefore(now, TRANSCRIPT_RETENTION_DAYS);
    const { count: transcripts } =
      await this.prisma.consultationSummary.updateMany({
        where: {
          transcript: { not: Prisma.DbNull },
          OR: [
            { validated_at: { lt: transcriptCutoff } },
            // Un resumen que falló y nadie revisó tampoco guarda la
            // transcripción para siempre.
            { pipeline_status: 'ERROR', updated_at: { lt: transcriptCutoff } },
          ],
        },
        data: {
          transcript: Prisma.DbNull,
          transcript_deleted_at: now,
          updated_at: now,
        },
      });

    const audioCutoff = new Date(
      now.getTime() - AUDIO_RETENTION_HOURS * 3_600_000,
    );
    const audioChunks = await removeChunks(this.prisma, this.audioBucket(), {
      created_at: { lt: audioCutoff },
    });

    return { expiredDrafts, transcripts, audioChunks };
  }

  private audioBucket(): AudioBucket {
    return this.supabase.getServiceClient().storage.from(AUDIO_BUCKET);
  }
}

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 3_600_000);
}
