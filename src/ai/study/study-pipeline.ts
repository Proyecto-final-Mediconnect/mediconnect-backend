/**
 * Borrador de HC a partir de un estudio en PDF: el pipeline de punta a punta.
 *
 * Dos etapas, con el profesional en el medio:
 *
 *   EXTRAER:  PDF → texto (sin OCR) → ¿es del paciente? → recortar encabezado y
 *             pie → seudonimizar → guardar cifrado (PARA_CONFIRMAR)
 *   [el profesional ve el texto tapado y confirma el envío]
 *   GENERAR:  volver a seudonimizar (tiene que dar el mismo texto que confirmó)
 *             → proveedor → validar → reidentificar → marcar lo que no figura
 *             tal cual en el PDF → guardar cifrado (LISTO)
 *
 * Corre en GitHub Actions (`ai-pipeline/run-summaries.ts`): acá solo está la
 * orquestación, sin dependencias, para probarla con piezas de mentira.
 *
 * Reglas:
 * - **Al proveedor no va el archivo ni ningún identificador**: solo el texto
 *   seudonimizado que vio el profesional. Ni ids de paciente ni de documento.
 * - **La tabla de equivalencias no se guarda.** En GENERAR se vuelve a armar
 *   seudonimizando el mismo texto; si no da exactamente el texto confirmado
 *   (`TEXTO_CAMBIO`), no se manda nada.
 * - **Documento retirado o sin permiso vigente: no se procesa** (`SIN_ACCESO`).
 * - **Ningún log lleva contenido**: ids del borrador y códigos de error.
 * - **La IA nunca escribe la HC**: el resultado queda LISTO hasta que el
 *   profesional lo firma.
 */
import { createHash } from 'node:crypto';
import type {
  KnownIdentities,
  PseudonymizedText,
} from '../pseudonymization/pseudonymizer';
import type { MarkerKind } from '../pseudonymization/markers';
import { MAX_PIPELINE_ATTEMPTS, retryDelayMs } from '../summary/pipeline-error';
import {
  countUnverified,
  mapStudyDraft,
  parseStudyDraft,
  reviewStudyDraft,
  type ReviewedStudyDraft,
} from './study-draft';
import { StudyPipelineError, type StudyErrorCode } from './study-error';
import {
  hasReadableText,
  matchPatient,
  STUDY_PATTERNS,
  trimStudyText,
} from './study-text';

export type StudyStage = 'EXTRAER' | 'GENERAR';

export interface StudyJob {
  /** `study_ai_drafts.id`. */
  id: string;
  documentId: string;
  patientId: string;
  /** El profesional que lo pidió y el único que lo ve. */
  professionalId: string;
  stage: StudyStage;
  /** Número de este intento en esta etapa (1 = el primero). */
  attempts: number;
}

export interface StudyDocument {
  bytes: Buffer;
  /** El SHA-256 que se guardó al subirlo. */
  sha256: string;
  mimeType: string;
}

export interface StoredExtraction {
  /** El texto de cada página, completo (para marcar los valores). */
  pages: string[];
  /** SHA-256 del texto seudonimizado que confirmó el profesional. */
  confirmedSha256: string;
}

export type StudyAuditAction =
  | 'AI_STUDY_TEXT_EXTRACTED'
  | 'AI_STUDY_EXTRACTION_CALL';

export interface StudyStore {
  /** Toma hasta `limit` trabajos vencidos con `FOR UPDATE SKIP LOCKED`. */
  claim(limit: number, now: Date): Promise<StudyJob[]>;
  /** Documento vigente y el profesional con permiso de lectura sobre la HC. */
  stillAllowed(job: StudyJob): Promise<boolean>;
  /** El paciente consintió que sus estudios se procesen con IA (ENG-269). */
  patientConsented(job: StudyJob): Promise<boolean>;
  loadDocument(job: StudyJob): Promise<StudyDocument>;
  knownIdentities(job: StudyJob): Promise<KnownIdentities>;
  /** Guarda el texto (cifrado) y deja el borrador PARA_CONFIRMAR. */
  saveExtraction(
    job: StudyJob,
    pages: string[],
    pseudonymizedText: string,
    now: Date,
  ): Promise<void>;
  loadExtraction(job: StudyJob): Promise<StoredExtraction>;
  /** Guarda el borrador (cifrado) y lo deja LISTO. */
  saveDraft(job: StudyJob, draft: ReviewedStudyDraft, now: Date): Promise<void>;
  /** `retryAt` null: queda en ERROR. */
  fail(
    job: StudyJob,
    code: StudyErrorCode,
    retryAt: Date | null,
    now: Date,
  ): Promise<void>;
  /** En `audit_logs`, con metadatos y nunca contenido. */
  audit(
    job: StudyJob,
    action: StudyAuditAction,
    metadata: Record<string, string | number | boolean>,
  ): Promise<void>;
}

export interface PdfTextExtractor {
  /** El texto de cada página. Tira `StudyPipelineError` (PDF_ILEGIBLE). */
  extract(pdf: Uint8Array): Promise<string[]>;
}

export interface StudyExtractor {
  /** Para la auditoría: proveedor y modelo. */
  readonly name: string;
  /**
   * Recibe SOLO texto seudonimizado y devuelve lo que contestó el modelo, sin
   * validar. Tira `StudyPipelineError` (EXTRACCION_*).
   */
  extract(pseudonymizedText: string): Promise<unknown>;
}

export interface StudyPseudonymize {
  pseudonymize(
    text: string,
    known: KnownIdentities,
    extraPatterns: readonly (readonly [MarkerKind, RegExp])[],
  ): Promise<PseudonymizedText>;
}

export interface StudyLogger {
  log(message: string): void;
  error(message: string): void;
}

export interface StudyRunResult {
  claimed: number;
  /** Texto listo para que el profesional confirme el envío. */
  toConfirm: number;
  /** Borrador listo para revisar. */
  ready: number;
  retrying: number;
  failed: number;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export class StudyPipeline {
  constructor(
    private readonly store: StudyStore,
    private readonly pdf: PdfTextExtractor,
    private readonly pseudonymizer: StudyPseudonymize,
    private readonly extractor: StudyExtractor,
    private readonly logger: StudyLogger = console,
  ) {}

  async runOnce(
    limit: number,
    clock: () => Date = () => new Date(),
  ): Promise<StudyRunResult> {
    const jobs = await this.store.claim(limit, clock());
    const result: StudyRunResult = {
      claimed: jobs.length,
      toConfirm: 0,
      ready: 0,
      retrying: 0,
      failed: 0,
    };
    for (const job of jobs) {
      try {
        if (!(await this.store.stillAllowed(job))) {
          throw new StudyPipelineError('SIN_ACCESO', false);
        }
        // En cada etapa: si lo retiró entre que se pidió y se confirmó, no se
        // manda nada.
        if (!(await this.store.patientConsented(job))) {
          throw new StudyPipelineError('SIN_CONSENTIMIENTO', false);
        }
        if (job.stage === 'EXTRAER') {
          await this.extractText(job, clock);
          result.toConfirm++;
        } else {
          await this.generate(job, clock);
          result.ready++;
        }
        this.logger.log(`Estudio ${job.id}: ${job.stage} listo.`);
      } catch (err) {
        result[await this.recordFailure(job, err, clock())]++;
      }
    }
    return result;
  }

  private async extractText(job: StudyJob, clock: () => Date): Promise<void> {
    const doc = await this.store.loadDocument(job);
    if (doc.mimeType !== 'application/pdf') {
      throw new StudyPipelineError('PDF_ILEGIBLE', false, 'no es PDF');
    }
    if (sha256OfBytes(doc.bytes) !== doc.sha256) {
      throw new StudyPipelineError('ARCHIVO_ALTERADO', false);
    }

    const pages = await this.pdf.extract(new Uint8Array(doc.bytes));
    if (!hasReadableText(pages)) {
      throw new StudyPipelineError('SIN_TEXTO', false);
    }

    const known = await this.store.knownIdentities(job);
    const match = matchPatient(pages, {
      firstName: known.patient.firstName,
      lastName: known.patient.lastName,
      dni: known.patient.dni,
    });
    if (!match.ok) {
      throw new StudyPipelineError('PACIENTE_NO_COINCIDE', false, match.reason);
    }

    const trimmed = trimStudyText(pages);
    if (!hasReadableText([trimmed.body])) {
      throw new StudyPipelineError('SIN_TEXTO', false, 'solo encabezado');
    }
    const pseudonymized = await this.pseudonymize(trimmed.body, known);

    await this.store.saveExtraction(job, pages, pseudonymized.text, clock());
    await this.store.audit(job, 'AI_STUDY_TEXT_EXTRACTED', {
      pages: pages.length,
      chars: pseudonymized.text.length,
      removedLines: trimmed.removedLines,
      patientMatchedBy: match.by,
      ...prefixed('masked_', pseudonymized.table.summary()),
    });
  }

  private async generate(job: StudyJob, clock: () => Date): Promise<void> {
    const { pages, confirmedSha256 } = await this.store.loadExtraction(job);
    const known = await this.store.knownIdentities(job);
    const pseudonymized = await this.pseudonymize(
      trimStudyText(pages).body,
      known,
    );
    if (sha256Hex(pseudonymized.text) !== confirmedSha256) {
      // Cambió el texto, los datos del paciente o el modelo de entidades: lo
      // que saldría no es lo que vio el profesional.
      throw new StudyPipelineError('TEXTO_CAMBIO', false);
    }

    const started = Date.now();
    const raw = await this.extractor.extract(pseudonymized.text);
    const draft = parseStudyDraft(raw);
    const reviewed = draft
      ? reviewStudyDraft(
          mapStudyDraft(draft, (text) => pseudonymized.table.reidentify(text)),
          pages.join('\n'),
        )
      : null;
    await this.store.audit(job, 'AI_STUDY_EXTRACTION_CALL', {
      provider: this.extractor.name,
      durationMs: Date.now() - started,
      valid: reviewed !== null,
      results: reviewed?.results.length ?? 0,
      unverified: reviewed ? countUnverified(reviewed) : 0,
      ...prefixed('masked_', pseudonymized.table.summary()),
    });
    if (!reviewed) {
      throw new StudyPipelineError(
        'EXTRACCION_INVALIDA',
        true,
        'no respeta el esquema',
      );
    }
    await this.store.saveDraft(job, reviewed, clock());
  }

  private async pseudonymize(
    body: string,
    known: KnownIdentities,
  ): Promise<PseudonymizedText> {
    try {
      return await this.pseudonymizer.pseudonymize(body, known, STUDY_PATTERNS);
    } catch (err) {
      // Un dato conocido a la vista o el modelo de entidades caído: no se manda
      // nada. Reintentar no cambia el texto.
      throw new StudyPipelineError(
        'SEUDONIMIZACION_FALLO',
        false,
        (err as Error).name,
      );
    }
  }

  private async recordFailure(
    job: StudyJob,
    err: unknown,
    now: Date,
  ): Promise<'retrying' | 'failed'> {
    const error =
      err instanceof StudyPipelineError
        ? err
        : new StudyPipelineError(
            'INTERNO',
            true,
            (err as Error)?.name ?? 'Error',
          );
    const retryAt =
      error.retryable && job.attempts < MAX_PIPELINE_ATTEMPTS
        ? new Date(now.getTime() + retryDelayMs(job.attempts))
        : null;
    this.logger.error(
      `Estudio ${job.id}: ${error.code} en ${job.stage} (intento ${job.attempts}/${MAX_PIPELINE_ATTEMPTS})${retryAt ? `, se reintenta ${retryAt.toISOString()}` : ', queda en ERROR'}.`,
    );
    try {
      await this.store.fail(job, error.code, retryAt, now);
    } catch (storeErr) {
      this.logger.error(
        `Estudio ${job.id}: tampoco se pudo registrar el error (${(storeErr as Error).name}).`,
      );
    }
    return retryAt ? 'retrying' : 'failed';
  }
}

function sha256OfBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function prefixed(
  prefix: string,
  counts: Partial<Record<string, number>>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts).map(([key, value]) => [
      `${prefix}${key}`,
      value ?? 0,
    ]),
  );
}
