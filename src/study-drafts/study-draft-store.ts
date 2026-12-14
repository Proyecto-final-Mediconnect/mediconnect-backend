/**
 * La cola de los borradores de HC a partir de un estudio en PDF, en Postgres.
 *
 * La usa el pipeline desde GitHub Actions (`ai-pipeline/run-summaries.ts`),
 * fuera de Nest: recibe sus piezas por constructor. Mismo diseño que
 * `PrismaPipelineStore` (resúmenes de consulta):
 *
 * - **Tomar trabajos:** `FOR UPDATE SKIP LOCKED` y un lock que vence. El intento
 *   se cuenta al tomarlo.
 * - **Cada escritura es condicional al estado**: si el profesional descartó el
 *   borrador mientras se procesaba, no se lo revive.
 * - **Todo lo que se guarda va cifrado** con la DEK del paciente, atado a su fila.
 * - **Auditoría** de cada paso del sistema, sin contenido.
 */
import { createClient } from '@supabase/supabase-js';
import { Prisma } from '../../generated/prisma/client';
import type { KnownIdentities } from '../ai/pseudonymization/pseudonymizer';
import type { ReviewedStudyDraft } from '../ai/study/study-draft';
import {
  StudyPipelineError,
  type StudyErrorCode,
} from '../ai/study/study-error';
import type {
  StoredExtraction,
  StudyAuditAction,
  StudyDocument,
  StudyJob,
  StudyStore,
} from '../ai/study/study-pipeline';
import { sha256Hex } from '../ai/study/study-pipeline';
import { MAX_PIPELINE_ATTEMPTS } from '../ai/summary/pipeline-error';
import { readablePatientWhere } from '../clinical-records/readable-patient';
import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import {
  storedFileAt,
  type FieldLocation,
} from '../common/crypto/data-encryption';
import type { PrismaService } from '../prisma/prisma.service';
import { isEncryptedObject, objectIdOf } from '../stored-files/object-path';
import { readStudyConsent } from './study-consent';

/** El bucket de los documentos del paciente (`PATIENT_DOCUMENTS_BUCKET`). */
export const STUDY_DOCUMENTS_BUCKET = 'patient-documents';

/** Cuánto dura el lock de un trabajo tomado. Un PDF tarda segundos. */
export const STUDY_LOCK_MINUTES = 15;

export const studyFieldAt = (
  draftId: string,
  field: 'extracted_text' | 'pseudonymized_text' | 'draft_content',
): FieldLocation => ({ table: 'study_ai_drafts', rowId: draftId, field });

/** Lo que se usa del cliente de Storage, para poder probarlo. */
export interface DocumentBucket {
  download(
    path: string,
  ): Promise<{ data: Blob | null; error: { message: string } | null }>;
}

/** El bucket con la service role, para el pipeline que corre fuera de Nest. */
export function serviceDocumentsBucket(
  url: string,
  serviceRoleKey: string,
): DocumentBucket {
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  }).storage.from(STUDY_DOCUMENTS_BUCKET);
}

/** El texto extraído, como se guarda (cifrado). */
interface StoredPages {
  pages: string[];
}

function parsePages(value: unknown): string[] | null {
  if (typeof value !== 'object' || value === null) return null;
  const pages = (value as Partial<StoredPages>).pages;
  return Array.isArray(pages) && pages.every((p) => typeof p === 'string')
    ? pages
    : null;
}

export { parsePages as parseStoredPages };

interface ClaimedRow {
  id: string;
  document_id: string;
  patient_id: string;
  requested_by: string;
  status: 'EXTRAYENDO' | 'GENERANDO';
  attempts: number;
}

export class PrismaStudyStore implements StudyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: ClinicalDataCipher,
    private readonly bucket: DocumentBucket,
  ) {}

  async claim(limit: number, now: Date): Promise<StudyJob[]> {
    const lockedUntil = new Date(now.getTime() + STUDY_LOCK_MINUTES * 60_000);
    // Una corrida que murió con el último intento: queda en ERROR.
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE study_ai_drafts
         SET status = 'ERROR'::study_draft_status,
             last_error = 'INTERNO',
             locked_until = NULL,
             updated_at = ${now}
       WHERE status IN ('EXTRAYENDO'::study_draft_status, 'GENERANDO'::study_draft_status)
         AND locked_until < ${now}
         AND attempts >= ${MAX_PIPELINE_ATTEMPTS}
    `);
    const rows = await this.prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
      UPDATE study_ai_drafts AS d
         SET attempts = d.attempts + 1,
             locked_until = ${lockedUntil},
             updated_at = ${now}
       WHERE d.id IN (
         SELECT id
           FROM study_ai_drafts
          WHERE status IN ('EXTRAYENDO'::study_draft_status, 'GENERANDO'::study_draft_status)
            AND next_attempt_at <= ${now}
            AND (locked_until IS NULL OR locked_until < ${now})
          ORDER BY next_attempt_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING d.id, d.document_id, d.patient_id, d.requested_by, d.status::text AS status, d.attempts
    `);
    return rows.map((row) => ({
      id: row.id,
      documentId: row.document_id,
      patientId: row.patient_id,
      professionalId: row.requested_by,
      stage: row.status === 'EXTRAYENDO' ? 'EXTRAER' : 'GENERAR',
      attempts: row.attempts,
    }));
  }

  async stillAllowed(job: StudyJob): Promise<boolean> {
    const count = await this.prisma.studyAiDraft.count({
      where: {
        id: job.id,
        document: { withdrawn_at: null },
        patient: readablePatientWhere(job.professionalId),
      },
    });
    return count > 0;
  }

  async patientConsented(job: StudyJob): Promise<boolean> {
    return (await readStudyConsent(this.prisma, job.patientId)) === 'GRANTED';
  }

  async loadDocument(job: StudyJob): Promise<StudyDocument> {
    const doc = await this.prisma.patientDocument.findFirstOrThrow({
      where: { id: job.documentId, patient_id: job.patientId },
      select: { storage_path: true, sha256: true, mime_type: true },
    });
    const { data, error } = await this.bucket.download(doc.storage_path);
    if (error || !data) {
      // Sin el mensaje de Storage: puede traer la ruta.
      throw new StudyPipelineError('INTERNO', true, 'no se pudo bajar el PDF');
    }
    const blob = Buffer.from(await data.arrayBuffer());
    const bytes = isEncryptedObject(doc.storage_path)
      ? await this.cipher.openFile(
          job.patientId,
          storedFileAt(STUDY_DOCUMENTS_BUCKET, objectIdOf(doc.storage_path)),
          blob,
        )
      : blob;
    return { bytes, sha256: doc.sha256, mimeType: doc.mime_type };
  }

  async knownIdentities(job: StudyJob): Promise<KnownIdentities> {
    const [patient, professional] = await Promise.all([
      this.prisma.patient.findUniqueOrThrow({
        where: { profile_id: job.patientId },
        select: {
          first_name: true,
          last_name: true,
          dni: true,
          phone: true,
          address: true,
          profile: { select: { email: true } },
        },
      }),
      this.prisma.professional.findUniqueOrThrow({
        where: { profile_id: job.professionalId },
        select: {
          first_name: true,
          last_name: true,
          license_number: true,
          profile: { select: { email: true } },
        },
      }),
    ]);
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

  async saveExtraction(
    job: StudyJob,
    pages: string[],
    pseudonymizedText: string,
    now: Date,
  ): Promise<void> {
    const [extracted, pseudonymized] = await Promise.all([
      this.cipher.sealJson(
        job.patientId,
        studyFieldAt(job.id, 'extracted_text'),
        { pages } satisfies StoredPages,
      ),
      this.cipher.sealJson(
        job.patientId,
        studyFieldAt(job.id, 'pseudonymized_text'),
        pseudonymizedText,
      ),
    ]);
    await this.prisma.studyAiDraft.updateMany({
      where: { id: job.id, status: 'EXTRAYENDO' },
      data: {
        extracted_text: extracted as Prisma.InputJsonValue,
        pseudonymized_text: pseudonymized as Prisma.InputJsonValue,
        pseudonymized_sha256: sha256Hex(pseudonymizedText),
        status: 'PARA_CONFIRMAR',
        last_error: null,
        locked_until: null,
        updated_at: now,
      },
    });
  }

  async loadExtraction(job: StudyJob): Promise<StoredExtraction> {
    const row = await this.prisma.studyAiDraft.findUniqueOrThrow({
      where: { id: job.id },
      select: { extracted_text: true, pseudonymized_sha256: true },
    });
    const openValue = await this.cipher.openerFor(job.patientId);
    const pages = parsePages(
      openValue(studyFieldAt(job.id, 'extracted_text'), row.extracted_text),
    );
    if (!pages || !row.pseudonymized_sha256) {
      throw new StudyPipelineError('INTERNO', false, 'texto guardado ilegible');
    }
    return { pages, confirmedSha256: row.pseudonymized_sha256 };
  }

  async saveDraft(
    job: StudyJob,
    draft: ReviewedStudyDraft,
    now: Date,
  ): Promise<void> {
    const sealed = await this.cipher.sealJson(
      job.patientId,
      studyFieldAt(job.id, 'draft_content'),
      draft,
    );
    await this.prisma.studyAiDraft.updateMany({
      where: { id: job.id, status: 'GENERANDO' },
      data: {
        draft_content: sealed as Prisma.InputJsonValue,
        status: 'LISTO',
        generated_at: now,
        last_error: null,
        locked_until: null,
        updated_at: now,
      },
    });
  }

  async fail(
    job: StudyJob,
    code: StudyErrorCode,
    retryAt: Date | null,
    now: Date,
  ): Promise<void> {
    const stage = job.stage === 'EXTRAER' ? 'EXTRAYENDO' : 'GENERANDO';
    await this.prisma.studyAiDraft.updateMany({
      where: { id: job.id, status: stage },
      data: retryAt
        ? {
            next_attempt_at: retryAt,
            last_error: code,
            locked_until: null,
            updated_at: now,
          }
        : {
            status: 'ERROR',
            last_error: code,
            locked_until: null,
            updated_at: now,
          },
    });
  }

  async audit(
    job: StudyJob,
    action: StudyAuditAction,
    metadata: Record<string, string | number | boolean>,
  ): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actor_id: null,
        action,
        resource_type: 'study_ai_drafts',
        resource_id: job.id,
        metadata: { ...metadata, documentId: job.documentId },
      },
    });
  }
}
