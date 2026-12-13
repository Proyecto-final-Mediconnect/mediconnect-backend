import { ReidentificationTable } from '../pseudonymization/markers';
import type { KnownIdentities } from '../pseudonymization/pseudonymizer';
import { PipelineError, retryDelayMs } from './pipeline-error';
import type { SummaryDraft } from './summary-draft';
import {
  SummaryPipeline,
  type AudioSource,
  type AudioTrack,
  type PipelineJob,
  type PipelineStore,
  type Pseudonymize,
  type Summarizer,
  type Transcriber,
} from './summary-pipeline';
import type { TrackSegment, Transcript } from './transcript';

const NOW = new Date('2026-12-10T15:00:00.000Z');

const KNOWN: KnownIdentities = {
  patient: { firstName: 'Rosa', lastName: 'Paz', dni: '30123456' },
  professional: { firstName: 'Martín', lastName: 'Gómez' },
};

const DRAFT = {
  reason: 'Control de [PACIENTE].',
  findings: 'Refiere cefalea.',
  diagnosis: 'Cefalea tensional.',
  plan: 'Paracetamol 500 mg. Control con [PROFESIONAL].',
  corrections: [{ heard: 'para seta mol', meant: 'paracetamol' }],
};

const STORED: Transcript = {
  version: 1,
  segments: [{ speaker: 'PACIENTE', startSec: 0, text: 'Me duele.' }],
};

function job(overrides: Partial<PipelineJob> = {}): PipelineJob {
  return {
    id: 'job-1',
    consultationId: 'c-1',
    patientId: 'p-1',
    attempts: 1,
    hasTranscript: false,
    ...overrides,
  };
}

function track(speaker: AudioTrack['speaker']): AudioTrack {
  return { speaker, audio: Buffer.from('audio'), extension: 'webm' };
}

function defaultTranscribe(t: AudioTrack): Promise<TrackSegment[]> {
  return Promise.resolve(
    t.speaker === 'PROFESIONAL'
      ? [{ startSec: 0, text: 'Hola Rosa, ¿qué te trae?' }]
      : [{ startSec: 3, text: 'Me duele la cabeza.' }],
  );
}

function defaultPseudonymize(text: string) {
  const table = new ReidentificationTable('Rosa Paz', 'Martín Gómez');
  return Promise.resolve({
    text: text.replace('Rosa', table.markerFor('PACIENTE', 'Rosa')),
    table,
  });
}

function setup(
  options: {
    jobs?: PipelineJob[];
    tracks?: AudioTrack[];
    transcribe?: (track: AudioTrack) => Promise<TrackSegment[]>;
    summarize?: (text: string) => Promise<unknown>;
    pseudonymize?: Pseudonymize['pseudonymize'];
  } = {},
) {
  const saved: { transcript?: Transcript; summary?: SummaryDraft } = {};
  const failures: { code: string; retryAt: Date | null }[] = [];
  const audits: string[] = [];
  const sentToModel: string[] = [];
  /** Orden en que pasaron las cosas que importan. */
  const events: string[] = [];
  const calls = { tracks: 0, transcribe: 0 };

  const store: PipelineStore = {
    claim: () => Promise.resolve(options.jobs ?? [job()]),
    loadTranscript: () => Promise.resolve(STORED),
    saveTranscript: (_job, transcript) => {
      saved.transcript = transcript;
      events.push('saveTranscript');
      return Promise.resolve();
    },
    knownIdentities: () => Promise.resolve(KNOWN),
    saveSummary: (_job, draft) => {
      saved.summary = draft;
      return Promise.resolve();
    },
    fail: (_job, code, retryAt) => {
      failures.push({ code, retryAt });
      return Promise.resolve();
    },
    audit: (_job, action) => {
      audits.push(action);
      return Promise.resolve();
    },
  };
  const audio: AudioSource = {
    tracks: () => {
      calls.tracks++;
      return Promise.resolve(
        options.tracks ?? [track('PROFESIONAL'), track('PACIENTE')],
      );
    },
    deleteAll: () => {
      events.push('deleteAudio');
      return Promise.resolve();
    },
  };
  const transcriber: Transcriber = {
    name: 'fake-stt',
    transcribe: (t) => {
      calls.transcribe++;
      return (options.transcribe ?? defaultTranscribe)(t);
    },
  };
  const pseudonymizer: Pseudonymize = {
    pseudonymize: options.pseudonymize ?? defaultPseudonymize,
  };
  const summarizer: Summarizer = {
    name: 'fake-llm',
    summarize: (text) => {
      sentToModel.push(text);
      return options.summarize
        ? options.summarize(text)
        : Promise.resolve(DRAFT);
    },
  };
  const logger = { log: jest.fn(), error: jest.fn() };

  const pipeline = new SummaryPipeline(
    store,
    audio,
    transcriber,
    pseudonymizer,
    summarizer,
    logger,
  );
  return {
    pipeline,
    saved,
    failures,
    audits,
    sentToModel,
    events,
    calls,
    logger,
  };
}

const run = (pipeline: SummaryPipeline) => pipeline.runOnce(5, () => NOW);

describe('SummaryPipeline', () => {
  it('test_should_store_reidentified_summary_given_recorded_consultation', async () => {
    const t = setup();

    const result = await run(t.pipeline);

    expect(result).toEqual({ claimed: 1, ready: 1, retrying: 0, failed: 0 });
    expect(t.saved.transcript?.segments.map((s) => s.speaker)).toEqual([
      'PROFESIONAL',
      'PACIENTE',
    ]);
    // Reidentificado de nuestro lado, con el nombre completo.
    expect(t.saved.summary).toEqual({
      reason: 'Control de Rosa Paz.',
      findings: 'Refiere cefalea.',
      diagnosis: 'Cefalea tensional.',
      plan: 'Paracetamol 500 mg. Control con Martín Gómez.',
      corrections: [{ heard: 'para seta mol', meant: 'paracetamol' }],
    });
    expect(t.audits).toEqual([
      'AI_TRANSCRIPTION_CALL',
      'AI_TRANSCRIPTION_CALL',
      'AI_SUMMARY_CALL',
    ]);
  });

  it('test_should_send_only_pseudonymized_text_given_patient_named_in_transcript', async () => {
    const t = setup();

    await run(t.pipeline);

    expect(t.sentToModel).toHaveLength(1);
    expect(t.sentToModel[0]).toContain('[PACIENTE]');
    expect(t.sentToModel[0]).not.toContain('Rosa');
  });

  it('test_should_delete_audio_given_transcript_saved', async () => {
    const t = setup();

    await run(t.pipeline);

    expect(t.events).toEqual(['saveTranscript', 'deleteAudio']);
  });

  it('test_should_not_transcribe_again_given_transcript_from_previous_attempt', async () => {
    const t = setup({ jobs: [job({ hasTranscript: true, attempts: 2 })] });

    await run(t.pipeline);

    expect(t.calls).toEqual({ tracks: 0, transcribe: 0 });
    expect(t.saved.summary).toBeDefined();
  });

  it('test_should_fail_without_retry_given_no_audio', async () => {
    const t = setup({ tracks: [] });

    const result = await run(t.pipeline);

    expect(result.failed).toBe(1);
    expect(t.failures).toEqual([{ code: 'SIN_AUDIO', retryAt: null }]);
  });

  it('test_should_fail_without_retry_given_empty_audio', async () => {
    const t = setup({
      transcribe: () => Promise.resolve([{ startSec: 0, text: '  ' }]),
    });

    await run(t.pipeline);

    expect(t.failures).toEqual([{ code: 'AUDIO_VACIO', retryAt: null }]);
    expect(t.events).not.toContain('deleteAudio');
  });

  it('test_should_keep_audio_and_retry_given_transcription_provider_down', async () => {
    const t = setup({
      transcribe: () =>
        Promise.reject(new PipelineError('TRANSCRIPCION_FALLO', true, '503')),
    });

    const result = await run(t.pipeline);

    expect(result.retrying).toBe(1);
    expect(t.failures).toEqual([
      {
        code: 'TRANSCRIPCION_FALLO',
        retryAt: new Date(NOW.getTime() + retryDelayMs(1)),
      },
    ]);
    expect(t.events).not.toContain('deleteAudio');
  });

  it('test_should_leave_error_given_last_attempt_failed', async () => {
    const t = setup({
      jobs: [job({ attempts: 5, hasTranscript: true })],
      summarize: () =>
        Promise.reject(new PipelineError('RESUMEN_FALLO', true, '529')),
    });

    const result = await run(t.pipeline);

    expect(result.failed).toBe(1);
    expect(t.failures).toEqual([{ code: 'RESUMEN_FALLO', retryAt: null }]);
  });

  it('test_should_not_call_model_given_pseudonymization_leak', async () => {
    const t = setup({
      pseudonymize: () =>
        Promise.reject(
          new Error('Quedó un dato del tipo DNI después de seudonimizar.'),
        ),
    });

    await run(t.pipeline);

    expect(t.sentToModel).toHaveLength(0);
    expect(t.failures).toEqual([
      { code: 'SEUDONIMIZACION_FALLO', retryAt: null },
    ]);
  });

  it('test_should_retry_given_model_output_outside_schema', async () => {
    const t = setup({
      summarize: () => Promise.resolve({ resumen: 'texto libre' }),
    });

    await run(t.pipeline);

    expect(t.saved.summary).toBeUndefined();
    expect(t.failures[0].code).toBe('RESUMEN_INVALIDO');
    expect(t.failures[0].retryAt).not.toBeNull();
  });

  it('test_should_not_log_transcript_content_given_failure', async () => {
    const t = setup({
      summarize: () => Promise.reject(new Error('Rosa Paz DNI 30123456')),
    });

    await run(t.pipeline);

    const logged = JSON.stringify([
      t.logger.error.mock.calls,
      t.logger.log.mock.calls,
    ]);
    expect(t.failures[0].code).toBe('INTERNO');
    expect(logged).not.toContain('Rosa');
    expect(logged).not.toContain('30123456');
  });

  it('test_should_process_next_job_given_previous_failed', async () => {
    let calls = 0;
    const t = setup({
      jobs: [job({ id: 'a' }), job({ id: 'b' })],
      summarize: () => {
        calls++;
        return calls === 1
          ? Promise.reject(new PipelineError('RESUMEN_FALLO', true))
          : Promise.resolve(DRAFT);
      },
    });

    const result = await run(t.pipeline);

    expect(result).toEqual({ claimed: 2, ready: 1, retrying: 1, failed: 0 });
  });

  it('test_should_shift_each_recording_by_its_offset_given_several_per_speaker', async () => {
    const t = setup({
      tracks: [
        { ...track('PROFESIONAL'), offsetSec: 0 },
        // El paciente entró 3 min después y recargó la página a los 10 min.
        { ...track('PACIENTE'), offsetSec: 180 },
        { ...track('PACIENTE'), offsetSec: 600 },
      ],
      transcribe: (t) =>
        Promise.resolve(
          t.speaker === 'PROFESIONAL'
            ? [
                { startSec: 0, text: 'Hola.' },
                { startSec: 300, text: '¿Desde cuándo?' },
              ]
            : t.offsetSec === 180
              ? [{ startSec: 10, text: 'Me duele.' }]
              : [{ startSec: 5, text: 'Desde ayer.' }],
        ),
    });

    await run(t.pipeline);

    expect(
      t.saved.transcript?.segments.map((s) => [s.startSec, s.text]),
    ).toEqual([
      [0, 'Hola.'],
      [190, 'Me duele.'],
      [300, '¿Desde cuándo?'],
      [605, 'Desde ayer.'],
    ]);
  });

  it('test_should_skip_recording_given_provider_rejects_it', async () => {
    const t = setup({
      tracks: [track('PROFESIONAL'), track('PACIENTE')],
      transcribe: (t) =>
        t.speaker === 'PACIENTE'
          ? Promise.reject(
              new PipelineError('TRANSCRIPCION_FALLO', false, 'HTTP 400'),
            )
          : defaultTranscribe(t),
    });

    const result = await run(t.pipeline);

    expect(result.ready).toBe(1);
    expect(t.saved.transcript?.segments.map((s) => s.speaker)).toEqual([
      'PROFESIONAL',
    ]);
    expect(t.events).toEqual(['saveTranscript', 'deleteAudio']);
  });

  it('test_should_fail_given_provider_rejects_every_recording', async () => {
    const t = setup({
      transcribe: () =>
        Promise.reject(
          new PipelineError('TRANSCRIPCION_FALLO', false, 'HTTP 400'),
        ),
    });

    await run(t.pipeline);

    expect(t.failures).toEqual([
      { code: 'TRANSCRIPCION_FALLO', retryAt: null },
    ]);
    expect(t.events).not.toContain('deleteAudio');
  });

  it('test_should_retry_whole_job_given_provider_down_on_one_recording', async () => {
    const t = setup({
      transcribe: (t) =>
        t.speaker === 'PACIENTE'
          ? Promise.reject(
              new PipelineError('TRANSCRIPCION_FALLO', true, 'HTTP 503'),
            )
          : defaultTranscribe(t),
    });

    const result = await run(t.pipeline);

    expect(result.retrying).toBe(1);
    expect(t.saved.transcript).toBeUndefined();
    expect(t.events).not.toContain('deleteAudio');
  });
});
