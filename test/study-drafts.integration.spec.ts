import { createHash, randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PrismaClient } from '../generated/prisma';
import { Pseudonymizer } from '../src/ai/pseudonymization/pseudonymizer';
import { STUDY_CASES } from '../src/ai/study/study-fixtures';
import {
  StudyPipeline,
  type PdfTextExtractor,
  type StudyExtractor,
} from '../src/ai/study/study-pipeline';
import type { AiPipelineDispatcher } from '../src/ai-summaries/ai-pipeline.dispatcher';
import {
  AI_ASSISTED_EXTENSION,
  AI_SOURCE_DOCUMENT_EXTENSION,
} from '../src/clinical-records/clinical-entry.fhir';
import { ClinicalRecordsService } from '../src/clinical-records/clinical-records.service';
import { isEncryptedJson } from '../src/common/crypto/data-encryption';
import type { PrismaService } from '../src/prisma/prisma.service';
import { STUDY_CONSENT_VERSION } from '../src/study-drafts/study-consent';
import { StudyConsentService } from '../src/study-drafts/study-consent.service';
import { PrismaStudyStore } from '../src/study-drafts/study-draft-store';
import { StudyDraftsService } from '../src/study-drafts/study-drafts.service';
import type { SupabaseService } from '../src/supabase/supabase.service';
import { encryptingCipher } from './memory-key-store';

/**
 * Borrador de HC a partir de un estudio en PDF, contra un Postgres real: la
 * autorización en el WHERE, la cola, el cifrado, la doble firma concurrente y
 * la retención. El PDF, el extractor y el modelo son de mentira (sin red).
 */
describe('Borradores de HC desde un PDF (integration)', () => {
  const prisma = new PrismaClient();
  const db = prisma as unknown as PrismaService;
  const cipher = encryptingCipher();
  const dispatcher = {
    dispatch: jest.fn().mockResolvedValue(true),
  } as unknown as AiPipelineDispatcher;
  const flags: Record<string, string> = { AI_STUDY_DRAFTS_ENABLED: 'true' };
  const config = {
    get: (key: string) => flags[key],
  } as unknown as ConfigService;
  const records = new ClinicalRecordsService(db, {} as SupabaseService, cipher);
  const service = new StudyDraftsService(
    db,
    cipher,
    records,
    dispatcher,
    config,
  );
  const consent = new StudyConsentService(db, service);
  const grant = (id: string) =>
    consent.decide(id, { accepted: true, version: STUDY_CONSENT_VERSION });
  const revoke = (id: string) =>
    consent.decide(id, { accepted: false, version: STUDY_CONSENT_VERSION });

  const testCase = STUDY_CASES[0];
  const PDF = Buffer.from('%PDF-1.4 ficticio');
  const store = new PrismaStudyStore(db, cipher, {
    download: () => Promise.resolve({ data: new Blob([PDF]), error: null }),
  });
  const pdfText: PdfTextExtractor = {
    extract: () =>
      Promise.resolve(testCase.pages.map((lines) => lines.join('\n'))),
  };
  const sent: string[] = [];
  const model: StudyExtractor = {
    name: 'fake:model',
    extract: (text) => {
      sent.push(text);
      return Promise.resolve({
        studyType: 'Hemograma',
        date: '[FECHA_1]',
        results: [
          {
            analyte: 'Hemoglobina',
            value: '13,5',
            unit: 'g/dL',
            referenceRange: '12,0 - 16,0',
          },
        ],
        conclusion: '',
      });
    },
  };
  const pipeline = new StudyPipeline(
    store,
    pdfText,
    new Pseudonymizer({
      recognize: (chunk) =>
        Promise.resolve(
          testCase.entities.filter((e) => chunk.includes(e.text)),
        ),
    }),
    model,
    { log: () => undefined, error: () => undefined },
  );

  let patientId: string;
  let proA: string;
  let proB: string;
  const createdProfiles: string[] = [];

  async function profile(role: 'PACIENTE' | 'PROFESIONAL') {
    const id = randomUUID();
    createdProfiles.push(id);
    await prisma.profile.create({
      data: { id, email: `${role}-${id}@test.local`, role },
    });
    if (role === 'PROFESIONAL') {
      await prisma.professional.create({
        data: {
          profile_id: id,
          first_name: 'Martín',
          last_name: 'Gómez',
          license_number: `MP-${id.slice(0, 8)}`,
        },
      });
    }
    return id;
  }

  async function pdfDocument(mime = 'application/pdf') {
    const doc = await prisma.patientDocument.create({
      data: {
        patient_id: patientId,
        type: 'ESTUDIO',
        title: 'Hemograma',
        storage_path: `${patientId}/${randomUUID()}.pdf`,
        sha256: createHash('sha256').update(PDF).digest('hex'),
        mime_type: mime,
        size_bytes: PDF.length,
      },
    });
    return doc.id;
  }

  /** Corre la cola hasta que no quede nada vencido. */
  async function drain() {
    while ((await pipeline.runOnce(10)).claimed > 0) {
      /* sigue */
    }
  }

  /** Un borrador LISTO para firmar. */
  async function readyDraft() {
    const docId = await pdfDocument();
    const requested = await service.request(proA, docId);
    await drain();
    const toConfirm = await service.get(proA, requested.id);
    await service.confirm(proA, requested.id, {
      textSha256: toConfirm.textSha256!,
    });
    await drain();
    return { docId, draftId: requested.id };
  }

  const SIGN = {
    studyType: 'Hemograma',
    date: '03/11/2026',
    results: [
      {
        analyte: 'Hemoglobina',
        value: '13,5',
        unit: 'g/dL',
        referenceRange: '12,0 - 16,0',
      },
    ],
    conclusion: 'Sin alteraciones.',
  };

  beforeAll(async () => {
    // `db push` (CI de integración) no crea índices parciales; las
    // migraciones sí. Se crea si falta, igual que en la migración.
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "study_ai_drafts_one_active_per_document"
        ON "study_ai_drafts"("document_id", "requested_by")
        WHERE "status" NOT IN ('FIRMADO', 'DESCARTADO')`);

    // Puede quedar de una corrida anterior en la misma base descartable.
    await prisma.patient.updateMany({
      where: { dni: '30123456' },
      data: { dni: null },
    });
    patientId = await profile('PACIENTE');
    await prisma.patient.create({
      data: {
        profile_id: patientId,
        first_name: 'Lucía',
        last_name: 'Fernández',
        dni: '30123456',
      },
    });
    proA = await profile('PROFESIONAL');
    proB = await profile('PROFESIONAL');
    await prisma.appointment.create({
      data: {
        patient_id: patientId,
        professional_id: proA,
        scheduled_at: new Date('2026-12-01T15:00:00.000Z'),
        duration_minutes: 30,
        price: 10000,
        status: 'COMPLETADO',
      },
    });
    await grant(patientId);
  });

  afterAll(async () => {
    // Las suites comparten la base y corren en serie en cualquier orden: lo que
    // quede acá rompe a otras (p. ej. `professional.deleteMany()` del catálogo
    // choca con las FK de turnos, entradas y auditoría).
    const ids = createdProfiles;
    try {
      await prisma.studyAiDraft.deleteMany({
        where: { patient_id: { in: ids } },
      });
      await prisma.clinicalRecordEntry.deleteMany({
        where: { patient_id: { in: ids } },
      });
      await prisma.patientDocument.deleteMany({
        where: { patient_id: { in: ids } },
      });
      await prisma.appointment.deleteMany({
        where: { patient_id: { in: ids } },
      });
      await prisma.auditLog.deleteMany({ where: { actor_id: { in: ids } } });
      await prisma.patient.deleteMany({ where: { profile_id: { in: ids } } });
      await prisma.professional.deleteMany({
        where: { profile_id: { in: ids } },
      });
      await prisma.profile.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('test_should_run_full_flow_and_sign_entry_with_provenance', async () => {
    const docId = await pdfDocument();
    const requested = await service.request(proA, docId);
    expect(requested.state).toBe('EXTRAYENDO');

    await drain();
    const toConfirm = await service.get(proA, requested.id);
    expect(toConfirm.state).toBe('PARA_CONFIRMAR');
    expect(toConfirm.pseudonymizedText).toContain('Hemoglobina 13,5');
    expect(toConfirm.pseudonymizedText).not.toContain('30.123.456');
    // Hasta confirmar no se llamó al modelo.
    expect(sent).toHaveLength(0);

    // Lo guardado está cifrado.
    const raw = await prisma.studyAiDraft.findUniqueOrThrow({
      where: { id: requested.id },
    });
    expect(isEncryptedJson(raw.extracted_text)).toBe(true);
    expect(isEncryptedJson(raw.pseudonymized_text)).toBe(true);
    expect(JSON.stringify(raw)).not.toContain('Hemoglobina');

    await expect(
      service.confirm(proA, requested.id, { textSha256: 'f'.repeat(64) }),
    ).rejects.toBeInstanceOf(ConflictException);
    await service.confirm(proA, requested.id, {
      textSha256: toConfirm.textSha256!,
    });
    await drain();
    expect(sent.at(-1)).toBe(toConfirm.pseudonymizedText);
    for (const id of [patientId, docId, requested.id, proA]) {
      expect(sent.join('\n')).not.toContain(id);
    }

    const ready = await service.get(proA, requested.id);
    expect(ready.state).toBe('LISTO');
    expect(ready.draft?.date).toBe('03/11/2026');
    expect(ready.draft?.results[0].unverified).toEqual([]);

    const signed = await service.sign(proA, requested.id, SIGN);
    expect(signed.state).toBe('FIRMADO');
    const row = await prisma.studyAiDraft.findUniqueOrThrow({
      where: { id: requested.id },
    });
    expect(row.incorporated_entry_id).toBe(signed.entryId);
    expect(row.extracted_text).toBeNull();
    expect(row.pseudonymized_text).toBeNull();
    expect(row.draft_content).toBeNull();

    const opened = (await cipher.openerFor(patientId))(
      {
        table: 'clinical_record_entries',
        rowId: signed.entryId!,
        field: 'content',
      },
      (
        await prisma.clinicalRecordEntry.findUniqueOrThrow({
          where: { id: signed.entryId! },
        })
      ).content,
    ) as { extension: { url: string; extension?: unknown[] }[] };
    const urls = opened.extension.map((e) => e.url);
    expect(urls).toEqual([AI_ASSISTED_EXTENSION, AI_SOURCE_DOCUMENT_EXTENSION]);
    expect(JSON.stringify(opened.extension[1])).toContain(
      `DocumentReference/${docId}`,
    );
    expect(JSON.stringify(opened.extension[1])).toContain(
      `Practitioner/${proA}`,
    );

    const actions = await prisma.auditLog.findMany({
      where: { resource_id: requested.id },
      select: { action: true, metadata: true },
    });
    expect(actions.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'AI_STUDY_DRAFT_REQUESTED',
        'AI_STUDY_TEXT_EXTRACTED',
        'AI_STUDY_DRAFT_READ',
        'AI_STUDY_SEND_CONFIRMED',
        'AI_STUDY_EXTRACTION_CALL',
        'AI_STUDY_DRAFT_SIGNED',
      ]),
    );
    expect(JSON.stringify(actions)).not.toContain('Hemoglobina');
  });

  it('test_should_create_one_entry_given_two_concurrent_signatures', async () => {
    const { draftId } = await readyDraft();
    const before = await prisma.clinicalRecordEntry.count({
      where: { patient_id: patientId },
    });

    const results = await Promise.allSettled([
      service.sign(proA, draftId, SIGN),
      service.sign(proA, draftId, SIGN),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ConflictException);
    expect(
      await prisma.clinicalRecordEntry.count({
        where: { patient_id: patientId },
      }),
    ).toBe(before + 1);
  });

  it('test_should_keep_one_active_draft_given_two_concurrent_requests', async () => {
    const docId = await pdfDocument();
    const [a, b] = await Promise.all([
      service.request(proA, docId),
      service.request(proA, docId),
    ]);
    expect(a.id).toBe(b.id);
    expect(
      await prisma.studyAiDraft.count({ where: { document_id: docId } }),
    ).toBe(1);
  });

  it('test_should_hide_draft_from_other_professional', async () => {
    const { docId, draftId } = await readyDraft();
    await expect(service.request(proB, docId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    for (const call of [
      () => service.get(proB, draftId),
      () => service.sign(proB, draftId, SIGN),
      () => service.discard(proB, draftId),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(NotFoundException);
    }
    expect((await service.listForPatient(proB, patientId)).drafts).toEqual([]);
  });

  it('test_should_not_sign_nor_process_given_document_withdrawn', async () => {
    const { docId, draftId } = await readyDraft();
    await prisma.patientDocument.update({
      where: { id: docId },
      data: { withdrawn_at: new Date() },
    });
    await expect(service.sign(proA, draftId, SIGN)).rejects.toBeInstanceOf(
      ConflictException,
    );

    const other = await pdfDocument();
    const pending = await service.request(proA, other);
    await prisma.patientDocument.update({
      where: { id: other },
      data: { withdrawn_at: new Date() },
    });
    await drain();
    const row = await prisma.studyAiDraft.findUniqueOrThrow({
      where: { id: pending.id },
    });
    expect(row.status).toBe('ERROR');
    expect(row.last_error).toBe('SIN_ACCESO');
    expect(row.extracted_text).toBeNull();
  });

  it('test_should_deny_everything_given_permission_lost', async () => {
    const pro = await profile('PROFESIONAL');
    const appointment = await prisma.appointment.create({
      data: {
        patient_id: patientId,
        professional_id: pro,
        scheduled_at: new Date('2026-12-02T15:00:00.000Z'),
        duration_minutes: 30,
        price: 10000,
        status: 'CONFIRMADO',
      },
    });
    const docId = await pdfDocument();
    const draft = await service.request(pro, docId);
    await prisma.appointment.update({
      where: { id: appointment.id },
      data: { status: 'CANCELADO' },
    });
    await expect(service.get(pro, draft.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await drain();
    expect(
      (
        await prisma.studyAiDraft.findUniqueOrThrow({
          where: { id: draft.id },
        })
      ).last_error,
    ).toBe('SIN_ACCESO');
  });

  it('test_should_reject_non_pdf_and_disabled_flag', async () => {
    const json = await pdfDocument('application/fhir+json');
    await expect(service.request(proA, json)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    flags.AI_STUDY_DRAFTS_ENABLED = 'false';
    try {
      await expect(
        service.request(proA, await pdfDocument()),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(await service.listForPatient(proA, patientId)).toEqual({
        enabled: false,
        patientConsent: false,
        drafts: [],
      });
      // Con la función apagada no se puede llamar a nada.
      const someDraft = (
        await prisma.studyAiDraft.findFirstOrThrow({
          where: { requested_by: proA },
          select: { id: true },
        })
      ).id;
      for (const call of [
        () => service.get(proA, someDraft),
        () => service.sign(proA, someDraft, SIGN),
        () => service.discard(proA, someDraft),
        () => service.retry(proA, someDraft),
        () => service.confirm(proA, someDraft, { textSha256: 'f'.repeat(64) }),
      ]) {
        await expect(call()).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      }
    } finally {
      flags.AI_STUDY_DRAFTS_ENABLED = 'true';
    }
  });

  it('test_should_discard_and_purge_content', async () => {
    const { draftId } = await readyDraft();
    const discarded = await service.discard(proA, draftId);
    expect(discarded.state).toBe('DESCARTADO');
    const row = await prisma.studyAiDraft.findUniqueOrThrow({
      where: { id: draftId },
    });
    expect(row.draft_content).toBeNull();
    expect(row.extracted_text).toBeNull();

    // Uno abandonado hace 31 días vence en la purga.
    const abandoned = await readyDraft();
    const old = new Date(Date.now() - 31 * 24 * 3_600_000);
    await prisma.studyAiDraft.update({
      where: { id: abandoned.draftId },
      data: { updated_at: old },
    });
    const summary = await service.purge();
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    const purged = await prisma.studyAiDraft.findUniqueOrThrow({
      where: { id: abandoned.draftId },
    });
    expect(purged.status).toBe('DESCARTADO');
    expect(purged.draft_content).toBeNull();
    expect(purged.content_deleted_at).not.toBeNull();
  });
  describe('consentimiento del paciente (ENG-269)', () => {
    /** Otro paciente, atendido por proA, que todavía no decidió nada. */
    async function patientWithoutConsent() {
      const id = await profile('PACIENTE');
      await prisma.patient.create({
        data: { profile_id: id, first_name: 'Ana', last_name: 'Ruiz' },
      });
      await prisma.appointment.create({
        data: {
          patient_id: id,
          professional_id: proA,
          scheduled_at: new Date('2026-12-03T15:00:00.000Z'),
          duration_minutes: 30,
          price: 10000,
          status: 'COMPLETADO',
        },
      });
      const doc = await prisma.patientDocument.create({
        data: {
          patient_id: id,
          type: 'ESTUDIO',
          title: 'Hemograma',
          storage_path: `${id}/${randomUUID()}.pdf`,
          sha256: createHash('sha256').update(PDF).digest('hex'),
          mime_type: 'application/pdf',
          size_bytes: PDF.length,
        },
      });
      return { id, docId: doc.id };
    }

    it('test_should_reject_request_given_patient_without_consent', async () => {
      const other = await patientWithoutConsent();
      expect((await consent.get(other.id)).status).toBe('PENDING');
      await expect(service.request(proA, other.docId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(
        await prisma.studyAiDraft.count({ where: { patient_id: other.id } }),
      ).toBe(0);
      expect(
        (await service.listForPatient(proA, other.id)).patientConsent,
      ).toBe(false);

      // Si dice que no, tampoco.
      await revoke(other.id);
      expect((await consent.get(other.id)).status).toBe('DECLINED');
      await expect(service.request(proA, other.docId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('test_should_allow_request_given_patient_consent', async () => {
      const other = await patientWithoutConsent();
      await grant(other.id);
      expect((await consent.get(other.id)).status).toBe('GRANTED');
      expect(
        (await service.listForPatient(proA, other.id)).patientConsent,
      ).toBe(true);
      // Un profesional sin acceso a la HC no se entera del consentimiento.
      expect(
        (await service.listForPatient(proB, other.id)).patientConsent,
      ).toBe(false);
      const draft = await service.request(proA, other.docId);
      expect(draft.state).toBe('EXTRAYENDO');
    });

    it('test_should_discard_drafts_and_send_nothing_given_consent_revoked', async () => {
      // El paciente del PDF ficticio: tiene que pasar la extracción.
      const docId = await pdfDocument();
      const draft = await service.request(proA, docId);
      await drain();
      const toConfirm = await service.get(proA, draft.id);
      expect(toConfirm.state).toBe('PARA_CONFIRMAR');

      const before = sent.length;
      await revoke(patientId);
      try {
        const row = await prisma.studyAiDraft.findUniqueOrThrow({
          where: { id: draft.id },
        });
        expect(row.status).toBe('DESCARTADO');
        expect(row.extracted_text).toBeNull();
        expect(row.pseudonymized_text).toBeNull();
        await expect(
          service.confirm(proA, draft.id, {
            textSha256: toConfirm.textSha256!,
          }),
        ).rejects.toBeInstanceOf(ConflictException);
        await expect(
          service.request(proA, await pdfDocument()),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await drain();
        expect(sent).toHaveLength(before);
      } finally {
        await grant(patientId);
      }
    });

    it('test_should_stop_pipeline_given_consent_text_changed', async () => {
      const other = await patientWithoutConsent();
      await grant(other.id);
      const draft = await service.request(proA, other.docId);
      // Una decisión con una versión vieja del texto ya no vale.
      await prisma.auditLog.create({
        data: {
          actor_id: other.id,
          action: 'AI_STUDY_CONSENT_GRANTED',
          resource_type: 'patients',
          resource_id: other.id,
          metadata: { version: '2000-01-01' },
        },
      });
      await drain();
      const row = await prisma.studyAiDraft.findUniqueOrThrow({
        where: { id: draft.id },
      });
      expect(row.status).toBe('ERROR');
      expect(row.last_error).toBe('SIN_CONSENTIMIENTO');
      expect(row.extracted_text).toBeNull();
    });

    it('test_should_reject_stale_version_and_grant_with_flag_off', async () => {
      const other = await patientWithoutConsent();
      await expect(
        consent.decide(other.id, { accepted: true, version: '2000-01-01' }),
      ).rejects.toBeInstanceOf(ConflictException);
      flags.AI_STUDY_DRAFTS_ENABLED = 'false';
      try {
        await expect(grant(other.id)).rejects.toBeInstanceOf(ConflictException);
        // Retirarlo se puede siempre.
        expect((await revoke(other.id)).status).toBe('DECLINED');
      } finally {
        flags.AI_STUDY_DRAFTS_ENABLED = 'true';
      }
    });
  });
});
