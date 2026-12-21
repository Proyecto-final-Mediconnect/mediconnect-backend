import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { PipelineErrorCode } from '../ai/summary/pipeline-error';
import {
  parseSummaryDraft,
  SUMMARY_FIELDS,
  type SummaryDraft,
} from '../ai/summary/summary-draft';
import {
  parseTranscript,
  type TranscriptSegment,
} from '../ai/summary/transcript';
import { ClinicalRecordsService } from '../clinical-records/clinical-records.service';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { PrismaService } from '../prisma/prisma.service';
import { AiPipelineDispatcher } from './ai-pipeline.dispatcher';
import type { AcceptSummaryDto } from './dto/accept-summary.dto';
import { summaryContentAt, transcriptAt } from './pipeline-store';

/**
 * En qué está el resumen de IA de una consulta, para el profesional:
 * - `SIN_GRABACION`: la consulta no se grabó (sin consentimiento o sin audio).
 * - `EN_CURSO`: en la cola o procesándose, incluidos los reintentos solos.
 * - `LISTO`: hay un borrador para revisar.
 * - `ERROR`: falló y no se va a reintentar solo.
 * - `VALIDADO` / `DESCARTADO`: el profesional ya lo revisó.
 */
export type AiSummaryState =
  | 'SIN_GRABACION'
  | 'EN_CURSO'
  | 'LISTO'
  | 'ERROR'
  | 'VALIDADO'
  | 'DESCARTADO';

export interface AiSummaryView {
  consultationId: string;
  state: AiSummaryState;
  /** Solo en `ERROR`. */
  errorCode: PipelineErrorCode | null;
  /** Si tiene sentido ofrecer "Reintentar" (en `ERROR`). */
  canRetry: boolean;
  /** Solo en `LISTO`. */
  draft: SummaryDraft | null;
  /** En `LISTO`, mientras no se purgue. */
  transcript: TranscriptSegment[] | null;
  /**
   * En `LISTO`: el nombre del paciente, para mostrar la transcripción como
   * conversación (ENG-270). Lo pone la app: a la IA le llega seudonimizada.
   */
  patientName: string | null;
  generatedAt: string | null;
  validatedAt: string | null;
  /** La entrada de la HC que se creó al aceptarlo. */
  entryId: string | null;
}

/**
 * Los errores que pueden salir distinto si se reintenta. Los otros dependen de
 * la consulta (no hay audio, no se dijo nada, quedó un dato a la vista) y
 * reintentar daría lo mismo: el profesional escribe la evolución a mano.
 */
const RETRYABLE_BY_PROFESSIONAL: ReadonlySet<string> =
  new Set<PipelineErrorCode>([
    'TRANSCRIPCION_FALLO',
    'RESUMEN_FALLO',
    'RESUMEN_RECHAZADO',
    'RESUMEN_INVALIDO',
    'INTERNO',
  ]);

const NOT_FOUND = 'No encontramos esa consulta entre las tuyas.';
const ALREADY_REVIEWED =
  'Este resumen ya no está pendiente de revisión. Actualizá la pantalla.';
const ENTRY_ALREADY_EXISTS =
  'Esta consulta ya tiene una evolución en la historia clínica. Descartá el resumen.';
const NOTHING_TO_RETRY =
  'El audio de esta consulta ya se borró (se guarda hasta 72 h). Escribí la evolución a mano.';

const SUMMARY_SELECT = {
  id: true,
  status: true,
  pipeline_status: true,
  last_error: true,
  summary_content: true,
  transcript: true,
  generated_at: true,
  validated_at: true,
  incorporated_entry_id: true,
} as const satisfies Prisma.ConsultationSummarySelect;

type SummaryRow = Prisma.ConsultationSummaryGetPayload<{
  select: typeof SUMMARY_SELECT;
}>;

/**
 * ENG-79 / ENG-153 — La revisión del resumen de IA (ADR-020, punto 6).
 *
 * **La IA nunca escribe la historia clínica.** El borrador queda en
 * `consultation_summaries` hasta que el profesional de esa consulta lo acepta
 * (se crea la entrada de la HC con lo que él dejó, marcada como asistida por IA)
 * o lo descarta (se borra).
 *
 * Solo lo ve el profesional de la consulta: ni el paciente ni otro profesional.
 * El paciente ve la entrada validada en su HC, como cualquier otra. Cada vez que
 * se descifra el borrador queda en `audit_logs`.
 */
@Injectable()
export class AiSummariesService {
  private readonly logger = new Logger(AiSummariesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: ClinicalDataCipher,
    private readonly records: ClinicalRecordsService,
    private readonly dispatcher: AiPipelineDispatcher,
  ) {}

  async get(
    professionalId: string,
    consultationId: string,
  ): Promise<AiSummaryView> {
    const { patientId, patientName, summary, hasAudio } = await this.read(
      professionalId,
      consultationId,
    );
    // Recién terminada, la consulta con audio todavía no está en la cola (la
    // encola el job de cada minuto): para el profesional ya está en curso.
    if (!summary) {
      return hasAudio
        ? { ...emptyView(consultationId), state: 'EN_CURSO' }
        : emptyView(consultationId);
    }

    const view = baseView(consultationId, summary, hasAudio);
    if (view.state !== 'LISTO') return view;

    const openValue = await this.cipher.openerFor(patientId);
    view.draft = parseSummaryDraft(
      openValue(summaryContentAt(summary.id), summary.summary_content),
    );
    view.transcript =
      summary.transcript === null
        ? null
        : (parseTranscript(
            openValue(transcriptAt(summary.id), summary.transcript),
          )?.segments ?? null);
    view.patientName = patientName;

    // Como la lectura de la HC: si no queda registrado, no se devuelve.
    await this.prisma.auditLog.create({
      data: {
        actor_id: professionalId,
        action: 'AI_SUMMARY_READ',
        resource_type: 'consultation_summaries',
        resource_id: summary.id,
        metadata: { consultationId },
      },
    });
    return view;
  }

  /**
   * Acepta el borrador revisado: crea la entrada de la HC con lo que dejó el
   * profesional (editado o no) y marca el resumen como validado.
   *
   * Primero se reclama el resumen con un UPDATE condicional: si dos pestañas
   * aceptan a la vez, solo una crea la entrada (la tabla es append-only y una
   * entrada duplicada no se podría borrar). Si crear la entrada falla, el
   * resumen vuelve a quedar pendiente.
   */
  async accept(
    professionalId: string,
    consultationId: string,
    dto: AcceptSummaryDto,
    now: Date = new Date(),
  ): Promise<AiSummaryView> {
    const { patientId, summary } = await this.read(
      professionalId,
      consultationId,
    );
    if (
      !summary ||
      summary.pipeline_status !== 'LISTO' ||
      summary.status !== 'PENDIENTE_VALIDACION'
    ) {
      throw new ConflictException(ALREADY_REVIEWED);
    }
    // Si el profesional ya cargó la evolución a mano, aceptar el resumen
    // dejaría dos entradas de la misma consulta en una tabla append-only.
    const existingEntry = await this.prisma.clinicalRecordEntry.findFirst({
      where: { consultation_id: consultationId },
      select: { id: true },
    });
    if (existingEntry) throw new ConflictException(ENTRY_ALREADY_EXISTS);

    const openValue = await this.cipher.openerFor(patientId);
    const proposed = parseSummaryDraft(
      openValue(summaryContentAt(summary.id), summary.summary_content),
    );

    const claimed = await this.prisma.consultationSummary.updateMany({
      where: {
        id: summary.id,
        pipeline_status: 'LISTO',
        status: 'PENDIENTE_VALIDACION',
      },
      data: {
        status: 'VALIDADO',
        validated_by: professionalId,
        validated_at: now,
        updated_at: now,
      },
    });
    if (claimed.count === 0) throw new ConflictException(ALREADY_REVIEWED);

    let entryId: string;
    try {
      const entry = await this.records.addEntryAsProfessional(
        professionalId,
        patientId,
        {
          entryType: 'CONSULTA',
          consultationId,
          reason: dto.reason,
          findings: dto.findings,
          diagnosis: dto.diagnosis,
          plan: dto.plan,
        },
        now,
        { aiAssisted: true },
      );
      entryId = entry.id;
    } catch (err) {
      await this.prisma.consultationSummary.updateMany({
        where: {
          id: summary.id,
          status: 'VALIDADO',
          incorporated_entry_id: null,
        },
        data: {
          status: 'PENDIENTE_VALIDACION',
          validated_by: null,
          validated_at: null,
          updated_at: now,
        },
      });
      throw err;
    }

    // El borrador ya está en la HC tal como lo firmó el profesional: no se
    // guarda una segunda copia. La transcripción vive 30 días más (purga).
    await this.prisma.$transaction([
      this.prisma.consultationSummary.update({
        where: { id: summary.id },
        data: {
          incorporated_entry_id: entryId,
          summary_content: Prisma.DbNull,
          updated_at: now,
        },
      }),
      this.prisma.auditLog.create({
        data: {
          actor_id: professionalId,
          action: 'AI_SUMMARY_VALIDATED',
          resource_type: 'consultation_summaries',
          resource_id: summary.id,
          metadata: {
            consultationId,
            entryId,
            // Si lo cambió antes de aceptarlo. Sirve para medir qué tan útil es.
            edited: proposed ? wasEdited(proposed, dto) : true,
          },
        },
      }),
    ]);

    return {
      ...emptyView(consultationId),
      state: 'VALIDADO',
      generatedAt: summary.generated_at?.toISOString() ?? null,
      validatedAt: now.toISOString(),
      entryId,
    };
  }

  /**
   * Descarta el resumen (ENG-153): se borra el borrador y no entra nada a la
   * HC. Sirve también para cerrar uno que falló, si el profesional prefiere
   * escribir la evolución a mano.
   */
  async discard(
    professionalId: string,
    consultationId: string,
    now: Date = new Date(),
  ): Promise<AiSummaryView> {
    const { summary } = await this.read(professionalId, consultationId);
    if (!summary) throw new ConflictException(ALREADY_REVIEWED);

    const discarded = await this.prisma.consultationSummary.updateMany({
      where: {
        id: summary.id,
        status: 'PENDIENTE_VALIDACION',
        pipeline_status: { in: ['LISTO', 'ERROR'] },
      },
      data: {
        status: 'DESCARTADO',
        summary_content: Prisma.DbNull,
        validated_by: professionalId,
        validated_at: now,
        updated_at: now,
      },
    });
    if (discarded.count === 0) throw new ConflictException(ALREADY_REVIEWED);

    await this.prisma.auditLog.create({
      data: {
        actor_id: professionalId,
        action: 'AI_SUMMARY_DISCARDED',
        resource_type: 'consultation_summaries',
        resource_id: summary.id,
        metadata: { consultationId, pipelineStatus: summary.pipeline_status },
      },
    });

    return {
      ...emptyView(consultationId),
      state: 'DESCARTADO',
      generatedAt: summary.generated_at?.toISOString() ?? null,
      validatedAt: now.toISOString(),
    };
  }

  /** Vuelve a poner en la cola un resumen que falló, desde cero intentos. */
  async retry(
    professionalId: string,
    consultationId: string,
    now: Date = new Date(),
  ): Promise<AiSummaryView> {
    const { summary, hasAudio } = await this.read(
      professionalId,
      consultationId,
    );
    if (
      !summary ||
      summary.pipeline_status !== 'ERROR' ||
      summary.status !== 'PENDIENTE_VALIDACION'
    ) {
      throw new ConflictException(
        'Este resumen no está en error. Actualizá la pantalla.',
      );
    }
    if (!RETRYABLE_BY_PROFESSIONAL.has(summary.last_error ?? '')) {
      throw new ConflictException(
        'Este resumen no se puede volver a generar. Escribí la evolución a mano.',
      );
    }
    if (!hasPipelineInput(summary, hasAudio)) {
      throw new ConflictException(NOTHING_TO_RETRY);
    }

    const queued = await this.prisma.consultationSummary.updateMany({
      where: { id: summary.id, pipeline_status: 'ERROR' },
      data: {
        pipeline_status: 'EN_COLA',
        attempts: 0,
        next_attempt_at: now,
        last_error: null,
        updated_at: now,
      },
    });
    if (queued.count === 0) {
      throw new ConflictException(
        'Este resumen no está en error. Actualizá la pantalla.',
      );
    }
    await this.dispatcher.dispatch(now);

    return { ...emptyView(consultationId), state: 'EN_CURSO' };
  }

  /**
   * La consulta, si es del profesional, con su resumen. Un 404 igual para "no
   * existe" y "no es tuya": no confirma a un tercero que la consulta existe.
   */
  private async read(
    professionalId: string,
    consultationId: string,
  ): Promise<{
    patientId: string;
    patientName: string;
    summary: SummaryRow | null;
    hasAudio: boolean;
  }> {
    const consultation = await this.prisma.consultation.findFirst({
      where: {
        id: consultationId,
        appointment: { professional_id: professionalId },
      },
      select: {
        appointment: {
          select: {
            patient_id: true,
            patient: { select: { first_name: true, last_name: true } },
          },
        },
        summary: { select: SUMMARY_SELECT },
        _count: { select: { audio_chunks: true } },
      },
    });
    if (!consultation) throw new NotFoundException(NOT_FOUND);
    return {
      patientId: consultation.appointment.patient_id,
      patientName: fullName(consultation.appointment.patient),
      summary: consultation.summary,
      hasAudio: consultation._count.audio_chunks > 0,
    };
  }
}

/** "Julián Sosa". Sin espacios de más si falta una parte. */
export function fullName(person: {
  first_name: string;
  last_name: string;
}): string {
  return `${person.first_name} ${person.last_name}`.trim().replace(/\s+/g, ' ');
}

function emptyView(consultationId: string): AiSummaryView {
  return {
    consultationId,
    state: 'SIN_GRABACION',
    errorCode: null,
    canRetry: false,
    draft: null,
    transcript: null,
    patientName: null,
    generatedAt: null,
    validatedAt: null,
    entryId: null,
  };
}

/**
 * Si al pipeline le queda de dónde partir: la transcripción (los reintentos no
 * la repiten) o el audio. La purga borra el audio a las 72 h aunque el resumen
 * haya fallado (ADR-020, punto 7), y la transcripción a los 30 días.
 */
function hasPipelineInput(summary: SummaryRow, hasAudio: boolean): boolean {
  return summary.transcript !== null || hasAudio;
}

function baseView(
  consultationId: string,
  summary: SummaryRow,
  hasAudio: boolean,
): AiSummaryView {
  const view: AiSummaryView = {
    ...emptyView(consultationId),
    generatedAt: summary.generated_at?.toISOString() ?? null,
    validatedAt: summary.validated_at?.toISOString() ?? null,
    entryId: summary.incorporated_entry_id,
  };

  if (summary.status === 'VALIDADO') return { ...view, state: 'VALIDADO' };
  if (summary.status === 'DESCARTADO') return { ...view, state: 'DESCARTADO' };
  if (summary.pipeline_status === 'LISTO') return { ...view, state: 'LISTO' };
  if (summary.pipeline_status === 'ERROR') {
    const code = (summary.last_error ?? 'INTERNO') as PipelineErrorCode;
    return {
      ...view,
      state: 'ERROR',
      errorCode: code,
      canRetry:
        RETRYABLE_BY_PROFESSIONAL.has(code) &&
        hasPipelineInput(summary, hasAudio),
    };
  }
  return { ...view, state: 'EN_CURSO' };
}

function wasEdited(proposed: SummaryDraft, dto: AcceptSummaryDto): boolean {
  return SUMMARY_FIELDS.some(
    (field) => (dto[field] ?? '').trim() !== proposed[field].trim(),
  );
}
