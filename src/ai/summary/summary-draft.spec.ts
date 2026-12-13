import {
  mapSummaryDraft,
  MAX_CORRECTION_LENGTH,
  MAX_CORRECTIONS,
  parseSummaryDraft,
  SUMMARY_FIELD_LIMITS,
} from './summary-draft';
import { mergeTracks, parseTranscript, renderTranscript } from './transcript';

describe('parseSummaryDraft', () => {
  const valid = {
    reason: ' Control ',
    findings: 'Refiere cefalea.',
    diagnosis: '',
    plan: 'Control en 30 días.',
  };

  it('test_should_trim_fields_given_valid_draft', () => {
    expect(parseSummaryDraft(valid)).toEqual({
      ...valid,
      reason: 'Control',
      corrections: [],
    });
  });

  it('test_should_keep_corrections_given_draft_with_corrections', () => {
    expect(
      parseSummaryDraft({
        ...valid,
        corrections: [{ heard: ' En abril ', meant: 'enalapril' }],
      })?.corrections,
    ).toEqual([{ heard: 'En abril', meant: 'enalapril' }]);
  });

  it('test_should_drop_correction_given_empty_or_too_long_text', () => {
    expect(
      parseSummaryDraft({
        ...valid,
        corrections: [
          { heard: '', meant: 'enalapril' },
          { heard: 'x'.repeat(MAX_CORRECTION_LENGTH + 1), meant: 'y' },
          { heard: 'bizo prolol', meant: 'bisoprolol' },
        ],
      })?.corrections,
    ).toEqual([{ heard: 'bizo prolol', meant: 'bisoprolol' }]);
  });

  it('test_should_cap_corrections_given_more_than_the_limit', () => {
    const many = Array.from({ length: MAX_CORRECTIONS + 5 }, (_, i) => ({
      heard: `h${i}`,
      meant: `m${i}`,
    }));
    expect(
      parseSummaryDraft({ ...valid, corrections: many })?.corrections,
    ).toHaveLength(MAX_CORRECTIONS);
  });

  it('test_should_reidentify_corrections_given_a_mapper', () => {
    const draft = parseSummaryDraft({
      ...valid,
      corrections: [{ heard: '[PACIENTE]', meant: 'x' }],
    })!;
    expect(
      mapSummaryDraft(draft, (t) => t.replace('[PACIENTE]', 'Rosa'))
        .corrections,
    ).toEqual([{ heard: 'Rosa', meant: 'x' }]);
  });

  it.each([
    ['un campo de más', { ...valid, extra: 'x' }],
    ['un campo de menos', { reason: 'x', findings: 'x', diagnosis: 'x' }],
    ['un campo que no es texto', { ...valid, plan: 3 }],
    ['un array', [valid]],
    ['correcciones que no son lista', { ...valid, corrections: 'x' }],
    [
      'una corrección sin texto',
      { ...valid, corrections: [{ heard: 'x', meant: 3 }] },
    ],
    ['null', null],
    [
      'un campo más largo que el formulario',
      { ...valid, reason: 'x'.repeat(SUMMARY_FIELD_LIMITS.reason + 1) },
    ],
  ])('test_should_reject_draft_given_%s', (_case, value) => {
    expect(parseSummaryDraft(value)).toBeNull();
  });
});

describe('transcript', () => {
  it('test_should_interleave_tracks_by_time_given_two_speakers', () => {
    const transcript = mergeTracks({
      PROFESIONAL: [
        { startSec: 0, text: '¿Qué te trae?' },
        { startSec: 65, text: '¿Desde cuándo?' },
      ],
      PACIENTE: [
        { startSec: 4, text: 'Me duele la cabeza.' },
        { startSec: 70, text: 'Hace tres días.' },
        { startSec: 80, text: '   ' },
      ],
    });

    expect(renderTranscript(transcript)).toBe(
      [
        '[00:00] Profesional: ¿Qué te trae?',
        '[00:04] Paciente: Me duele la cabeza.',
        '[01:05] Profesional: ¿Desde cuándo?',
        '[01:10] Paciente: Hace tres días.',
      ].join('\n'),
    );
  });

  it('test_should_round_trip_given_stored_transcript', () => {
    const transcript = mergeTracks({
      PACIENTE: [{ startSec: 1, text: 'Hola' }],
    });
    expect(parseTranscript(JSON.parse(JSON.stringify(transcript)))).toEqual(
      transcript,
    );
  });

  it('test_should_reject_transcript_given_unknown_shape', () => {
    expect(
      parseTranscript({ version: 1, segments: [{ text: 'x' }] }),
    ).toBeNull();
    expect(parseTranscript('texto')).toBeNull();
  });
});
