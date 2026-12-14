import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client';
import {
  parseReviewedStudyDraft,
  renderStudyEntry,
  type ReviewedStudyDraft,
  type StudyDraft,
} from '../ai/study/study-draft';
import {
  STUDY_RETRYABLE_BY_PROFESSIONAL,
  type StudyErrorCode,
} from '../ai/study/study-error';
import { AiPipelineDispatcher } from '../ai-summaries/ai-pipeline.dispatcher';
import { ClinicalRecordsService } from '../clinical-records/clinical-records.service';
import { readablePatientWhere } from '../clinical-records/readable-patient';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { PrismaService } from '../prisma/prisma.service';
import { studyFieldAt } from './study-draft-store';
import { readStudyConsent } from './study-consent';
import type { ConfirmStudyDraftDto } from './dto/confirm-study-draft.dto';
import type { SignStudyDraftDto } from './dto/sign-study-draft.dto';

/** El tope de la evolución de un asiento (`ClinicalEntryContentDto.findings`). */
const MAX_FINDINGS = 5000;

/** Un borrador que nadie terminó en 30 días se descarta (mismo plazo que los resúmenes). */
export const STUDY_DRAFT_EXPIRY_DAYS = 30;

export type StudyDraftState =
  | 'EXTRAYENDO'
  | 'PARA_CONFIRMAR'
  | 'GENERANDO'
  | 'LISTO'
  | 'ERROR'
  | 'FIRMADO'
  | 'DESCARTADO';

const ACTIVE: StudyDraftState[] = [
  'EXTRAYENDO',
  'PARA_CONFIRMAR',
  'GENERANDO',
  'LISTO',
  'ERROR',
];

export interface StudyDraftSummaryView {
  id: string;
  documentId: string;
  state: StudyDraftState;
  errorCode: StudyErrorCode | null;
  requestedAt: string;
  updatedAt: string;
}

export interface StudyDraftView extends StudyDraftSummaryView {
  patientId: string;
  canRetry: boolean;
  document: { title: string; documentDate: string | null };
  /** Solo en PARA_CONFIRMAR: el texto tapado que se mandaría. */
  pseudonymizedText: string | null;
  /** Solo en PARA_CONFIRMAR: va en el body de `confirm`. */
  textSha256: string | null;
  /** Solo en LISTO: lo que propone la IA, con lo que no figura tal cual marcado. */
  draft: ReviewedStudyDraft | null;
  confirmedAt: string | null;
  generatedAt: string | null;
  signedAt: string | null;
  discardedAt: string | null;
  /** La entrada de la HC que se creó al firmar. */
  entryId: string | null;
}

export interface StudyDraftList {
  /** Si se puede pedir un borrador nuevo en este entorno. */
  enabled: boolean;
  /**
   * Si el paciente consintió que sus estudios se procesen con IA (ENG-269).
   * `false` también si el profesional no puede leer su HC o la función está
   * apagada: no confirma nada de un paciente ajeno.
   */
  patientConsent: boolean;
  /** Con la función apagada, vacía: no aparece nada. */
  drafts: StudyDraftSummaryView[];
}

export interface StudyDraftPurgeSummary {
  /** Borradores sin terminar que vencieron y se descartaron. */
  expired: number;
  /** Firmados o descartados a los que les quedaba contenido. */
  cleaned: number;
}

const NOT_FOUND = 'No encontramos ese borrador.';
const DOC_NOT_FOUND = 'No encontramos ese documento.';
const DISABLED = 'Armar borradores con IA no está disponible en este momento.';
const STALE = 'Este borrador cambió de estado. Actualizá la pantalla.';
const WITHDRAWN =
  'El paciente retiró este documento: el borrador ya no se puede usar.';
export const NO_CONSENT =
  'El paciente no autorizó que sus estudios se procesen con IA. Si querés usarlo, pedile que lo active desde Privacidad, en su cuenta.';

const DRAFT_SELECT = {
  id: true,
  document_id: true,
  patient_id: true,
  status: true,
  last_error: true,
  pseudonymized_text: true,
  pseudonymized_sha256: true,
  draft_content: true,
  created_at: true,
  updated_at: true,
  confirmed_at: true,
  generated_at: true,
  signed_at: true,
  discarded_at: true,
  incorporated_entry_id: true,
  document: {
    select: { title: true, document_date: true, withdrawn_at: true },
  },
} as const satisfies Prisma.StudyAiDraftSelect;

type DraftRow = Prisma.StudyAiDraftGetPayload<{
  select: typeof DRAFT_SELECT;
}>;

/** Contenido borrado: lo que queda de un borrador firmado o descartado. */
const NO_CONTENT = {
  extracted_text: Prisma.DbNull,
  pseudonymized_text: Prisma.DbNull,
  draft_content: Prisma.DbNull,
} as const;

/**
 * Borrador de HC a partir de un estudio en PDF que subió el paciente.
 *
 * El profesional lo pide, ve el texto tapado y confirma el envío; la IA
 * propone; el profesional compara con el PDF, corrige y firma (se crea la
 * entrada de la HC, marcada como extraída del documento con IA y revisada por
 * él) o lo descarta. **La IA nunca escribe la HC.**
 *
 * **Autorización en el WHERE de cada consulta** (el rol del backend hace bypass
 * de RLS): el borrador es del profesional que lo pidió, y solo mientras pueda
 * leer la HC del paciente (`readablePatientWhere`, la regla de
 * `assertCanReadFor`). Ajeno, inexistente y sin permiso dan el mismo 404.
 *
 * Cada paso queda en `audit_logs`, sin contenido. Los logs llevan solo ids.
 */
@Injectable()
export class StudyDraftsService {
  private readonly logger = new Logger(StudyDraftsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: ClinicalDataCipher,
    private readonly records: ClinicalRecordsService,
    private readonly dispatcher: AiPipelineDispatcher,
    private readonly config: ConfigService,
  ) {}

  /** Apagado por defecto: hace falta el interruptor y el cifrado. */
  get enabled(): boolean {
    return (
      this.config.get<string>('AI_STUDY_DRAFTS_ENABLED') === 'true' &&
      this.cipher.enabled
    );
  }

  /**
   * Pide un borrador para un PDF del paciente. Si ya hay uno vivo, es ese.
   * Sin el consentimiento del paciente (ENG-269), 403.
   */
  async request(
    professionalId: string,
    documentId: string,
    now: Date = new Date(),
  ): Promise<StudyDraftView> {
    this.assertEnabled();
    const doc = await this.prisma.patientDocument.findFirst({
      where: {
        id: documentId,
        withdrawn_at: null,
        patient: readablePatientWhere(professionalId),
      },
      select: { id: true, patient_id: true, mime_type: true },
    });
    if (!doc) throw new NotFoundException(DOC_NOT_FOUND);
    if (doc.mime_type !== 'application/pdf') {
      throw new UnprocessableEntityException(
        'Solo se puede armar un borrador a partir de un estudio en PDF.',
      );
    }
    await this.assertPatientConsent(doc.patient_id);

    const existing = await this.findActive(professionalId, documentId);
    if (existing) return this.toView(existing, null);

    const id = randomUUID();
    try {
      await this.prisma.$transaction([
        this.prisma.studyAiDraft.create({
          data: {
            id,
            document_id: doc.id,
            patient_id: doc.patient_id,
            requested_by: professionalId,
            status: 'EXTRAYENDO',
            next_attempt_at: now,
            created_at: now,
            updated_at: now,
          },
        }),
        this.audit(professionalId, 'AI_STUDY_DRAFT_REQUESTED', id, {
          documentId: doc.id,
          patientId: doc.patient_id,
        }),
      ]);
    } catch (err) {
      // Dos pedidos a la vez: el índice único parcial deja uno solo.
      if ((err as { code?: string }).code === 'P2002') {
        const winner = await this.findActive(professionalId, documentId);
        if (winner) return this.toView(winner, null);
      }
      throw err;
    }
    await this.dispatcher.dispatch(now);
    return this.toView(await this.read(professionalId, id), null);
  }

  /**
   * Los borradores del profesional para un paciente, del más nuevo al más
   * viejo. Con la función apagada no devuelve ninguno.
   */
  async listForPatient(
    professionalId: string,
    patientId: string,
  ): Promise<StudyDraftList> {
    if (!this.enabled) {
      return { enabled: false, patientConsent: false, drafts: [] };
    }
    const readable = await this.prisma.patient.count({
      where: {
        profile_id: patientId,
        ...readablePatientWhere(professionalId),
      },
    });
    const patientConsent =
      readable > 0 &&
      (await readStudyConsent(this.prisma, patientId)) === 'GRANTED';
    const rows = await this.prisma.studyAiDraft.findMany({
      where: {
        patient_id: patientId,
        requested_by: professionalId,
        patient: readablePatientWhere(professionalId),
      },
      select: {
        id: true,
        document_id: true,
        status: true,
        last_error: true,
        created_at: true,
        updated_at: true,
      },
      orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    return {
      enabled: true,
      patientConsent,
      drafts: rows.map((row) => ({
        id: row.id,
        documentId: row.document_id,
        state: row.status,
        errorCode: errorCodeOf(row.status, row.last_error),
        requestedAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      })),
    };
  }

  /**
   * El borrador. En PARA_CONFIRMAR trae el texto tapado y en LISTO lo que
   * propone la IA; descifrarlo queda en `audit_logs` y, si no se puede
   * registrar, no se devuelve (como la lectura de la HC).
   */
  async get(professionalId: string, draftId: string): Promise<StudyDraftView> {
    this.assertEnabled();
    const row = await this.read(professionalId, draftId);
    if (row.status !== 'PARA_CONFIRMAR' && row.status !== 'LISTO') {
      return this.toView(row, null);
    }
    const openValue = await this.cipher.openerFor(row.patient_id);
    const content =
      row.status === 'PARA_CONFIRMAR'
        ? openValue(
            studyFieldAt(row.id, 'pseudonymized_text'),
            row.pseudonymized_text,
          )
        : parseReviewedStudyDraft(
            openValue(studyFieldAt(row.id, 'draft_content'), row.draft_content),
          );
    await this.audit(professionalId, 'AI_STUDY_DRAFT_READ', row.id, {
      documentId: row.document_id,
      patientId: row.patient_id,
      state: row.status,
    });
    return this.toView(row, content);
  }

  /**
   * El profesional vio el texto tapado y confirma que se mande. Solo el texto
   * que vio: si el SHA-256 no coincide, no se manda.
   */
  async confirm(
    professionalId: string,
    draftId: string,
    dto: ConfirmStudyDraftDto,
    now: Date = new Date(),
  ): Promise<StudyDraftView> {
    this.assertEnabled();
    const row = await this.read(professionalId, draftId);
    if (row.document.withdrawn_at) throw new ConflictException(WITHDRAWN);
    if (row.status !== 'PARA_CONFIRMAR') throw new ConflictException(STALE);
    if (row.pseudonymized_sha256 !== dto.textSha256) {
      throw new ConflictException(
        'El texto cambió desde que lo viste. Actualizá la pantalla y revisalo de nuevo.',
      );
    }
    // Es lo que manda el texto al proveedor: el consentimiento se mira de nuevo.
    await this.assertPatientConsent(row.patient_id);

    const { count } = await this.prisma.studyAiDraft.updateMany({
      where: {
        ...this.ownWhere(professionalId, draftId),
        status: 'PARA_CONFIRMAR',
        pseudonymized_sha256: dto.textSha256,
        document: { withdrawn_at: null },
      },
      data: {
        status: 'GENERANDO',
        attempts: 0,
        next_attempt_at: now,
        last_error: null,
        confirmed_at: now,
        updated_at: now,
      },
    });
    if (count === 0) throw new ConflictException(STALE);
    await this.audit(professionalId, 'AI_STUDY_SEND_CONFIRMED', draftId, {
      documentId: row.document_id,
      patientId: row.patient_id,
    });
    await this.dispatcher.dispatch(now);
    return this.toView(await this.read(professionalId, draftId), null);
  }

  /**
   * Firma el borrador revisado: crea la entrada de la HC (tipo ESTUDIO, marcada
   * como extraída del documento con IA y revisada por quien firma) y borra todo
   * el contenido del borrador.
   *
   * Primero se reclama el borrador con un UPDATE condicional: con dos firmas a
   * la vez, solo una crea la entrada (la HC es append-only). Si crear la entrada
   * falla, el borrador vuelve a LISTO.
   */
  async sign(
    professionalId: string,
    draftId: string,
    dto: SignStudyDraftDto,
    now: Date = new Date(),
  ): Promise<StudyDraftView> {
    this.assertEnabled();
    const row = await this.read(professionalId, draftId);
    if (row.document.withdrawn_at) throw new ConflictException(WITHDRAWN);
    if (row.status !== 'LISTO') throw new ConflictException(STALE);

    const signed: StudyDraft = {
      studyType: dto.studyType,
      date: dto.date ?? '',
      conclusion: dto.conclusion ?? '',
      results: dto.results.map((r) => ({
        analyte: r.analyte,
        value: r.value,
        unit: r.unit ?? '',
        referenceRange: r.referenceRange ?? '',
      })),
    };
    const content = renderStudyEntry(signed);
    if ((content.findings ?? '').length > MAX_FINDINGS) {
      throw new BadRequestException(
        `Los resultados no entran en un asiento (${MAX_FINDINGS} caracteres). Acortá la conclusión o sacá renglones.`,
      );
    }
    const openValue = await this.cipher.openerFor(row.patient_id);
    const proposed = parseReviewedStudyDraft(
      openValue(studyFieldAt(row.id, 'draft_content'), row.draft_content),
    );

    const claimed = await this.prisma.studyAiDraft.updateMany({
      where: {
        ...this.ownWhere(professionalId, draftId),
        status: 'LISTO',
        document: { withdrawn_at: null },
      },
      data: { status: 'FIRMADO', signed_at: now, updated_at: now },
    });
    if (claimed.count === 0) throw new ConflictException(STALE);

    let entryId: string;
    try {
      const entry = await this.records.addEntryAsProfessional(
        professionalId,
        row.patient_id,
        { entryType: 'ESTUDIO', ...content },
        now,
        { aiAssisted: true, sourceDocumentId: row.document_id },
      );
      entryId = entry.id;
    } catch (err) {
      await this.prisma.studyAiDraft.updateMany({
        where: { id: draftId, status: 'FIRMADO', incorporated_entry_id: null },
        data: { status: 'LISTO', signed_at: null, updated_at: now },
      });
      throw err;
    }

    await this.prisma.$transaction([
      this.prisma.studyAiDraft.update({
        where: { id: draftId },
        data: {
          incorporated_entry_id: entryId,
          ...NO_CONTENT,
          content_deleted_at: now,
          updated_at: now,
        },
      }),
      this.audit(professionalId, 'AI_STUDY_DRAFT_SIGNED', draftId, {
        documentId: row.document_id,
        patientId: row.patient_id,
        entryId,
        results: signed.results.length,
        // Si lo cambió antes de firmar: mide qué tan útil es.
        edited: proposed ? wasEdited(proposed, signed) : true,
      }),
    ]);
    this.logger.log(
      `Borrador de estudio ${draftId} firmado: entrada ${entryId}.`,
    );
    return this.toView(await this.read(professionalId, draftId), null);
  }

  /** Descarta el borrador: se borra el texto y lo que propuso la IA. */
  async discard(
    professionalId: string,
    draftId: string,
    now: Date = new Date(),
  ): Promise<StudyDraftView> {
    this.assertEnabled();
    const row = await this.read(professionalId, draftId);
    const { count } = await this.prisma.studyAiDraft.updateMany({
      where: {
        ...this.ownWhere(professionalId, draftId),
        status: { in: ACTIVE },
      },
      data: {
        status: 'DESCARTADO',
        ...NO_CONTENT,
        locked_until: null,
        discarded_at: now,
        content_deleted_at: now,
        updated_at: now,
      },
    });
    if (count === 0) throw new ConflictException(STALE);
    await this.audit(professionalId, 'AI_STUDY_DRAFT_DISCARDED', draftId, {
      documentId: row.document_id,
      patientId: row.patient_id,
      state: row.status,
    });
    return this.toView(await this.read(professionalId, draftId), null);
  }

  /** Vuelve a poner en la cola un borrador que falló por el proveedor o la base. */
  async retry(
    professionalId: string,
    draftId: string,
    now: Date = new Date(),
  ): Promise<StudyDraftView> {
    this.assertEnabled();
    const row = await this.read(professionalId, draftId);
    if (row.document.withdrawn_at) throw new ConflictException(WITHDRAWN);
    if (row.status !== 'ERROR') throw new ConflictException(STALE);
    if (!canRetry(row)) {
      throw new ConflictException(
        'Este borrador no se puede volver a generar. Cargá el estudio a mano.',
      );
    }
    await this.assertPatientConsent(row.patient_id);
    // Si ya había confirmado el envío, se reintenta solo la segunda etapa.
    const status = row.confirmed_at ? 'GENERANDO' : 'EXTRAYENDO';
    const { count } = await this.prisma.studyAiDraft.updateMany({
      where: {
        ...this.ownWhere(professionalId, draftId),
        status: 'ERROR',
        document: { withdrawn_at: null },
      },
      data: {
        status,
        attempts: 0,
        next_attempt_at: now,
        last_error: null,
        updated_at: now,
      },
    });
    if (count === 0) throw new ConflictException(STALE);
    await this.audit(professionalId, 'AI_STUDY_DRAFT_RETRIED', draftId, {
      documentId: row.document_id,
      patientId: row.patient_id,
      stage: status,
    });
    await this.dispatcher.dispatch(now);
    return this.toView(await this.read(professionalId, draftId), null);
  }

  /**
   * Retención (job `purge-ai-data`): el borrador que nadie terminó en 30 días
   * se descarta con todo su contenido; a uno firmado o descartado que le haya
   * quedado contenido, se le borra.
   */
  async purge(now: Date = new Date()): Promise<StudyDraftPurgeSummary> {
    const cutoff = new Date(
      now.getTime() - STUDY_DRAFT_EXPIRY_DAYS * 24 * 3_600_000,
    );
    const { count: expired } = await this.prisma.studyAiDraft.updateMany({
      where: { status: { in: ACTIVE }, updated_at: { lt: cutoff } },
      data: {
        status: 'DESCARTADO',
        ...NO_CONTENT,
        locked_until: null,
        content_deleted_at: now,
        updated_at: now,
      },
    });
    const { count: cleaned } = await this.prisma.studyAiDraft.updateMany({
      where: {
        status: { in: ['FIRMADO', 'DESCARTADO'] },
        content_deleted_at: null,
        // Uno recién firmado todavía está borrando lo suyo.
        updated_at: { lt: new Date(now.getTime() - 3_600_000) },
      },
      data: { ...NO_CONTENT, content_deleted_at: now },
    });
    if (expired > 0) {
      this.logger.log(
        `${expired} borrador(es) de estudios vencieron sin terminar y se descartaron.`,
      );
    }
    return { expired, cleaned };
  }

  /**
   * Con la función apagada no se puede llamar a nada: ni pedir, ni leer, ni
   * firmar ni descartar (los borradores que quedaron los vence la purga).
   */
  private assertEnabled(): void {
    if (!this.enabled) throw new ServiceUnavailableException(DISABLED);
  }

  /** ENG-269: sin el consentimiento vigente del paciente no se manda nada. */
  private async assertPatientConsent(patientId: string): Promise<void> {
    if ((await readStudyConsent(this.prisma, patientId)) !== 'GRANTED') {
      throw new ForbiddenException(NO_CONSENT);
    }
  }

  /** Del profesional que lo pidió, y mientras pueda leer la HC del paciente. */
  private ownWhere(
    professionalId: string,
    draftId: string,
  ): Prisma.StudyAiDraftWhereInput {
    return {
      id: draftId,
      requested_by: professionalId,
      patient: readablePatientWhere(professionalId),
    };
  }

  private async read(
    professionalId: string,
    draftId: string,
  ): Promise<DraftRow> {
    const row = await this.prisma.studyAiDraft.findFirst({
      where: this.ownWhere(professionalId, draftId),
      select: DRAFT_SELECT,
    });
    if (!row) throw new NotFoundException(NOT_FOUND);
    return row;
  }

  private findActive(
    professionalId: string,
    documentId: string,
  ): Promise<DraftRow | null> {
    return this.prisma.studyAiDraft.findFirst({
      where: {
        document_id: documentId,
        requested_by: professionalId,
        status: { in: ACTIVE },
        patient: readablePatientWhere(professionalId),
      },
      select: DRAFT_SELECT,
    });
  }

  private audit(
    actorId: string,
    action: string,
    draftId: string,
    metadata: Record<string, string | number | boolean>,
  ) {
    return this.prisma.auditLog.create({
      data: {
        actor_id: actorId,
        action,
        resource_type: 'study_ai_drafts',
        resource_id: draftId,
        metadata,
      },
    });
  }

  private toView(row: DraftRow, content: unknown): StudyDraftView {
    const toConfirm = row.status === 'PARA_CONFIRMAR';
    return {
      id: row.id,
      documentId: row.document_id,
      patientId: row.patient_id,
      state: row.status,
      errorCode: errorCodeOf(row.status, row.last_error),
      canRetry: row.status === 'ERROR' && canRetry(row),
      document: {
        title: row.document.title,
        documentDate: row.document.document_date
          ? row.document.document_date.toISOString().slice(0, 10)
          : null,
      },
      pseudonymizedText:
        toConfirm && typeof content === 'string' ? content : null,
      textSha256:
        toConfirm && content !== null ? row.pseudonymized_sha256 : null,
      draft:
        row.status === 'LISTO' && content !== null
          ? (content as ReviewedStudyDraft)
          : null,
      requestedAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      confirmedAt: row.confirmed_at?.toISOString() ?? null,
      generatedAt: row.generated_at?.toISOString() ?? null,
      signedAt: row.signed_at?.toISOString() ?? null,
      discardedAt: row.discarded_at?.toISOString() ?? null,
      entryId: row.incorporated_entry_id,
    };
  }
}

function errorCodeOf(
  status: StudyDraftState,
  lastError: string | null,
): StudyErrorCode | null {
  return status === 'ERROR'
    ? ((lastError ?? 'INTERNO') as StudyErrorCode)
    : null;
}

function canRetry(row: Pick<DraftRow, 'last_error'>): boolean {
  return STUDY_RETRYABLE_BY_PROFESSIONAL.has(
    (row.last_error ?? 'INTERNO') as StudyErrorCode,
  );
}

function wasEdited(proposed: StudyDraft, signed: StudyDraft): boolean {
  const plain = (d: StudyDraft) =>
    JSON.stringify({
      studyType: d.studyType,
      date: d.date,
      conclusion: d.conclusion,
      results: d.results.map((r) => [
        r.analyte,
        r.value,
        r.unit,
        r.referenceRange,
      ]),
    });
  return plain(proposed) !== plain(signed);
}
