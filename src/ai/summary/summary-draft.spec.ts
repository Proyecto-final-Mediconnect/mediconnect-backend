import { parseSummaryDraft, SUMMARY_FIELD_LIMITS } from './summary-draft';
import { mergeTracks, parseTranscript, renderTranscript } from './transcript';

describe('parseSummaryDraft', () => {
  const valid = {
    reason: ' Control ',
    findings: 'Refiere cefalea.',
    diagnosis: '',
    plan: 'Control en 30 días.',
  };

  it('test_should_trim_fields_given_valid_draft', () => {
    expect(parseSummaryDraft(valid)).toEqual({ ...valid, reason: 'Control' });
  });

  it.each([
    ['un campo de más', { ...valid, extra: 'x' }],
    ['un campo de menos', { reason: 'x', findings: 'x', diagnosis: 'x' }],
    ['un campo que no es texto', { ...valid, plan: 3 }],
    ['un array', [valid]],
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
