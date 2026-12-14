import { createHash } from 'node:crypto';
import { MARKER_PATTERN } from '../pseudonymization/markers';
import {
  PseudonymizationLeakError,
  Pseudonymizer,
  type EntityRecognizer,
  type KnownIdentities,
  type RecognizedEntity,
} from '../pseudonymization/pseudonymizer';
import type { ReviewedStudyDraft } from './study-draft';
import type { StudyErrorCode } from './study-error';
import { StudyPipelineError } from './study-error';
import {
  OTHER_PATIENT_PAGES,
  STUDY_CASES,
  STUDY_PATIENT,
} from './study-fixtures';
import {
  sha256Hex,
  StudyPipeline,
  type StudyExtractor,
  type StudyJob,
  type StudyStore,
} from './study-pipeline';
import { buildTextPdf } from './test-pdf';

const IDS = {
  id: '6f1d1c6e-0b7f-4b0e-9d7a-2c1e5f4a3b21',
  documentId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  patientId: '1b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8',
  professionalId: '2c3d4e5f-6071-4b82-9ca3-b4c5d6e7f809',
};

function recognizer(entities: RecognizedEntity[]): EntityRecognizer {
  return {
    recognize: (chunk) =>
      Promise.resolve(entities.filter((e) => chunk.includes(e.text))),
  };
}

const silent = { log: () => undefined, error: () => undefined };

/** Un store en memoria que recuerda lo que se guardó. */
function memoryStore(options: {
  pages: string[][];
  known?: KnownIdentities;
  allowed?: boolean;
  consented?: boolean;
  pdfBytes?: Buffer;
  sha256?: string;
}) {
  const pdf = options.pdfBytes ?? buildTextPdf(options.pages);
  const state = {
    stage: 'EXTRAER' as StudyJob['stage'],
    attempts: 0,
    pages: null as string[] | null,
    pseudonymized: null as string | null,
    confirmedSha256: null as string | null,
    draft: null as ReviewedStudyDraft | null,
    failed: null as { code: StudyErrorCode; retryAt: Date | null } | null,
    audits: [] as { action: string; metadata: Record<string, unknown> }[],
    claimable: true,
    /** Si el paciente consintió (ENG-269); se puede cambiar entre etapas. */
    consented: options.consented ?? true,
  };
  const store: StudyStore = {
    claim: () => {
      if (!state.claimable) return Promise.resolve([]);
      state.claimable = false;
      state.attempts++;
      return Promise.resolve([
        { ...IDS, stage: state.stage, attempts: state.attempts },
      ]);
    },
    stillAllowed: () => Promise.resolve(options.allowed ?? true),
    patientConsented: () => Promise.resolve(state.consented),
    loadDocument: () =>
      Promise.resolve({
        bytes: pdf,
        sha256:
          options.sha256 ?? createHash('sha256').update(pdf).digest('hex'),
        mimeType: 'application/pdf',
      }),
    knownIdentities: () => Promise.resolve(options.known ?? STUDY_PATIENT),
    saveExtraction: (_job, pages, text) => {
      state.pages = pages;
      state.pseudonymized = text;
      return Promise.resolve();
    },
    loadExtraction: () =>
      Promise.resolve({
        pages: state.pages!,
        confirmedSha256: state.confirmedSha256!,
      }),
    saveDraft: (_job, draft) => {
      state.draft = draft;
      return Promise.resolve();
    },
    fail: (_job, code, retryAt) => {
      state.failed = { code, retryAt };
      return Promise.resolve();
    },
    audit: (_job, action, metadata) => {
      state.audits.push({ action, metadata });
      return Promise.resolve();
    },
  };
  /** Lo que haría el profesional al confirmar el texto que vio. */
  const confirm = () => {
    state.confirmedSha256 = sha256Hex(state.pseudonymized!);
    state.stage = 'GENERAR';
    state.attempts = 0;
    state.claimable = true;
  };
  return { store, state, confirm };
}

/** Un extractor de PDF de mentira: devuelve las páginas del caso. */
const pagesOf = (pages: string[][]) => ({
  extract: () => Promise.resolve(pages.map((lines) => lines.join('\n'))),
});

/** El "modelo": guarda lo que recibió y contesta lo que le digan. */
function fakeModel(answer: (text: string) => unknown) {
  const received: string[] = [];
  const extractor: StudyExtractor = {
    name: 'fake:model',
    extract: (text) => {
      received.push(text);
      return Promise.resolve(answer(text));
    },
  };
  return { extractor, received };
}

const VALID_ANSWER = {
  studyType: 'Hemograma',
  date: '[FECHA_1]',
  results: [
    {
      analyte: 'Hemoglobina',
      value: '13,5',
      unit: 'g/dL',
      referenceRange: '12,0 - 16,0',
    },
    {
      analyte: 'Glucemia',
      value: '98',
      unit: 'mg/dL',
      referenceRange: '70 - 110',
    },
  ],
  conclusion: 'Muestra de [PACIENTE].',
};

describe('StudyPipeline', () => {
  describe.each(STUDY_CASES)('caso: $name', (testCase) => {
    it('test_should_send_only_pseudonymized_text_without_identifiers_or_ids', async () => {
      const { store, state, confirm } = memoryStore({ pages: testCase.pages });
      const model = fakeModel(() => VALID_ANSWER);
      const pipeline = new StudyPipeline(
        store,
        pagesOf(testCase.pages),
        new Pseudonymizer(recognizer(testCase.entities)),
        model.extractor,
        silent,
      );

      const first = await pipeline.runOnce(5);
      expect(first).toMatchObject({ toConfirm: 1, failed: 0 });
      // Hasta que el profesional confirma, no se llama al modelo.
      expect(model.received).toHaveLength(0);

      confirm();
      const second = await pipeline.runOnce(5);
      expect(second).toMatchObject({ ready: 1, failed: 0 });

      const sent = model.received.join('\n');
      expect(sent).toBe(state.pseudonymized);
      for (const value of testCase.mustHide) {
        expect(sent).not.toContain(value);
      }
      for (const value of testCase.mustKeep) {
        expect(sent).toContain(value);
      }
      for (const id of Object.values(IDS)) {
        expect(sent).not.toContain(id);
      }
      // Ni el archivo ni sus bytes.
      expect(sent).not.toContain('%PDF');
    });
  });

  it('test_should_reidentify_and_flag_values_not_in_pdf', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state, confirm } = memoryStore({ pages });
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer(STUDY_CASES[0].entities)),
      fakeModel(() => VALID_ANSWER).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    confirm();
    await pipeline.runOnce(5);

    const draft = state.draft!;
    expect(draft.date).toBe('03/11/2026');
    expect(draft.conclusion).toBe('Muestra de Lucía Fernández.');
    expect(draft.results[0].unverified).toEqual([]);
    // El PDF dice 95, no 98: queda marcado para que lo compare.
    expect(draft.results[1].unverified).toEqual(['value']);
    expect(state.audits.map((a) => a.action)).toEqual([
      'AI_STUDY_TEXT_EXTRACTED',
      'AI_STUDY_EXTRACTION_CALL',
    ]);
    // La auditoría no lleva contenido.
    const audited = JSON.stringify(state.audits);
    expect(audited).not.toContain('Hemoglobina');
    expect(audited).not.toContain('Lucía');
  });

  it('test_should_fail_sin_texto_given_scanned_pdf', async () => {
    const { store, state } = memoryStore({ pages: [[]] });
    const model = fakeModel(() => VALID_ANSWER);
    const pipeline = new StudyPipeline(
      store,
      { extract: () => Promise.resolve(['']) },
      new Pseudonymizer(recognizer([])),
      model.extractor,
      silent,
    );
    expect(await pipeline.runOnce(5)).toMatchObject({ failed: 1 });
    expect(state.failed).toEqual({ code: 'SIN_TEXTO', retryAt: null });
    expect(state.pseudonymized).toBeNull();
  });

  it('test_should_reject_given_study_of_another_patient', async () => {
    const { store, state } = memoryStore({ pages: OTHER_PATIENT_PAGES });
    const pipeline = new StudyPipeline(
      store,
      pagesOf(OTHER_PATIENT_PAGES),
      new Pseudonymizer(recognizer([])),
      fakeModel(() => VALID_ANSWER).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    expect(state.failed?.code).toBe('PACIENTE_NO_COINCIDE');
    expect(state.pages).toBeNull();
  });

  it('test_should_not_process_given_document_withdrawn_or_no_permission', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state } = memoryStore({ pages, allowed: false });
    const pdf = { extract: jest.fn() };
    const pipeline = new StudyPipeline(
      store,
      pdf,
      new Pseudonymizer(recognizer([])),
      fakeModel(() => VALID_ANSWER).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    expect(state.failed).toEqual({ code: 'SIN_ACCESO', retryAt: null });
    expect(pdf.extract).not.toHaveBeenCalled();
  });

  it('test_should_not_read_pdf_given_patient_without_consent', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state } = memoryStore({ pages, consented: false });
    const pdf = { extract: jest.fn() };
    const pipeline = new StudyPipeline(
      store,
      pdf,
      new Pseudonymizer(recognizer([])),
      fakeModel(() => VALID_ANSWER).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    expect(state.failed).toEqual({ code: 'SIN_CONSENTIMIENTO', retryAt: null });
    expect(pdf.extract).not.toHaveBeenCalled();
  });

  it('test_should_send_nothing_given_consent_withdrawn_after_extraction', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state, confirm } = memoryStore({ pages });
    const model = fakeModel(() => VALID_ANSWER);
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer(STUDY_CASES[0].entities)),
      model.extractor,
      silent,
    );
    await pipeline.runOnce(5);
    expect(state.pseudonymized).not.toBeNull();

    state.consented = false;
    confirm();
    await pipeline.runOnce(5);
    expect(state.failed).toEqual({ code: 'SIN_CONSENTIMIENTO', retryAt: null });
    expect(model.received).toHaveLength(0);
    expect(state.draft).toBeNull();
  });

  it('test_should_fail_given_file_does_not_match_stored_sha256', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state } = memoryStore({ pages, sha256: '0'.repeat(64) });
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer([])),
      fakeModel(() => VALID_ANSWER).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    expect(state.failed?.code).toBe('ARCHIVO_ALTERADO');
  });

  it('test_should_send_nothing_given_known_identifier_left_visible', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state } = memoryStore({ pages });
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      {
        pseudonymize: () =>
          Promise.reject(new PseudonymizationLeakError('DNI')),
      },
      fakeModel(() => VALID_ANSWER).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    expect(state.failed).toEqual({
      code: 'SEUDONIMIZACION_FALLO',
      retryAt: null,
    });
    expect(state.pseudonymized).toBeNull();
  });

  it('test_should_send_nothing_given_text_differs_from_confirmed', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state, confirm } = memoryStore({ pages });
    const model = fakeModel(() => VALID_ANSWER);
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer(STUDY_CASES[0].entities)),
      model.extractor,
      silent,
    );
    await pipeline.runOnce(5);
    confirm();
    state.confirmedSha256 = sha256Hex('otro texto');
    await pipeline.runOnce(5);
    expect(state.failed?.code).toBe('TEXTO_CAMBIO');
    expect(model.received).toHaveLength(0);
  });

  it('test_should_retry_later_given_invalid_model_output', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state, confirm } = memoryStore({ pages });
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer(STUDY_CASES[0].entities)),
      fakeModel(() => ({ studyType: 'x' })).extractor,
      silent,
    );
    await pipeline.runOnce(5);
    confirm();
    expect(await pipeline.runOnce(5)).toMatchObject({ retrying: 1 });
    expect(state.failed?.code).toBe('EXTRACCION_INVALIDA');
    expect(state.failed?.retryAt).toBeInstanceOf(Date);
    expect(state.draft).toBeNull();
  });

  it('test_should_leave_error_given_model_refused', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, state, confirm } = memoryStore({ pages });
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer(STUDY_CASES[0].entities)),
      {
        name: 'fake',
        extract: () =>
          Promise.reject(new StudyPipelineError('EXTRACCION_RECHAZADA', false)),
      },
      silent,
    );
    await pipeline.runOnce(5);
    confirm();
    await pipeline.runOnce(5);
    expect(state.failed).toEqual({
      code: 'EXTRACCION_RECHAZADA',
      retryAt: null,
    });
  });

  it('test_should_not_log_content', async () => {
    const pages = STUDY_CASES[0].pages;
    const { store, confirm } = memoryStore({ pages });
    const lines: string[] = [];
    const logger = {
      log: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
    };
    const pipeline = new StudyPipeline(
      store,
      pagesOf(pages),
      new Pseudonymizer(recognizer(STUDY_CASES[0].entities)),
      fakeModel(() => ({})).extractor,
      logger,
    );
    await pipeline.runOnce(5);
    confirm();
    await pipeline.runOnce(5);
    const logged = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const value of [...STUDY_CASES[0].mustHide, 'Hemoglobina']) {
      expect(logged).not.toContain(value);
    }
    expect(logged.replace(MARKER_PATTERN, '')).not.toMatch(/\[/);
  });
});
