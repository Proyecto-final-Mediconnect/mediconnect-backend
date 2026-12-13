import {
  diarizedSegments,
  keepReadableSegments,
  keepSpokenSegments,
  TRANSCRIPTION_PROMPT,
  type WhisperSegment,
} from './whisper-segments';

const segment = (overrides: Partial<WhisperSegment> = {}): WhisperSegment => ({
  start: 0,
  text: ' Me duele la cabeza hace tres días.',
  no_speech_prob: 0.01,
  avg_logprob: -0.2,
  compression_ratio: 1.3,
  ...overrides,
});

describe('keepSpokenSegments', () => {
  it('test_should_keep_text_and_start_given_a_clear_segment', () => {
    expect(keepSpokenSegments([segment({ start: 12.5 })])).toEqual([
      { startSec: 12.5, text: ' Me duele la cabeza hace tres días.' },
    ]);
  });

  it('test_should_drop_segment_given_whisper_marks_it_as_silence', () => {
    expect(
      keepSpokenSegments([segment({ no_speech_prob: 0.9, avg_logprob: -1.4 })]),
    ).toEqual([]);
  });

  it('test_should_keep_segment_given_likely_silence_but_high_confidence', () => {
    // Igual que Whisper: con buena confianza se queda aunque parezca silencio.
    expect(
      keepSpokenSegments([segment({ no_speech_prob: 0.9, avg_logprob: -0.3 })]),
    ).toHaveLength(1);
  });

  it('test_should_drop_segment_given_repetitive_text', () => {
    expect(
      keepSpokenSegments([
        segment({
          text: ' gracias gracias gracias gracias',
          compression_ratio: 3.1,
        }),
      ]),
    ).toEqual([]);
  });

  it('test_should_drop_segment_given_letters_from_another_alphabet', () => {
    expect(keepSpokenSegments([segment({ text: ' daогда' })])).toEqual([]);
  });

  it('test_should_keep_segment_given_spanish_accents_and_numbers', () => {
    expect(
      keepSpokenSegments([
        segment({ text: ' Tomé ibuprofeno, ¿está bien? 120/80' }),
      ]),
    ).toHaveLength(1);
  });

  it('test_should_drop_segment_given_it_echoes_the_prompt', () => {
    const echo = TRANSCRIPTION_PROMPT.slice(0, 60);
    expect(keepSpokenSegments([segment({ text: ` ${echo}` })])).toEqual([]);
  });

  it('test_should_keep_short_phrase_given_it_also_appears_in_the_prompt', () => {
    expect(
      keepSpokenSegments([
        segment({ text: ' Ibuprofeno 400 mg cada 8 horas.' }),
      ]),
    ).toHaveLength(1);
  });

  it('test_should_drop_segment_given_empty_text', () => {
    expect(keepSpokenSegments([segment({ text: '  ' })])).toEqual([]);
  });
});

describe('keepReadableSegments', () => {
  it('test_should_keep_text_and_start_given_readable_segments', () => {
    expect(
      keepReadableSegments([
        { start: 3.2, text: ' Hace tres días que tengo fiebre.' },
      ]),
    ).toEqual([{ startSec: 3.2, text: ' Hace tres días que tengo fiebre.' }]);
  });

  it('test_should_drop_segment_given_empty_or_foreign_script_text', () => {
    expect(
      keepReadableSegments([
        { start: 0, text: ' ' },
        { start: 1, text: ' daогда' },
      ]),
    ).toEqual([]);
  });
});

describe('diarizedSegments', () => {
  it('test_should_return_start_and_text_given_a_diarized_response', () => {
    expect(
      diarizedSegments({
        text: 'Hola. ¿Cómo anda?',
        segments: [
          { id: 'seg_0', start: 0.4, end: 1.1, speaker: 'A', text: 'Hola.' },
          {
            id: 'seg_1',
            start: 1.5,
            end: 2.6,
            speaker: 'A',
            text: '¿Cómo anda?',
          },
        ],
      }),
    ).toEqual([
      { start: 0.4, text: 'Hola.' },
      { start: 1.5, text: '¿Cómo anda?' },
    ]);
  });

  it('test_should_return_empty_given_a_response_without_segments', () => {
    expect(diarizedSegments({ text: 'Hola.' })).toEqual([]);
  });

  it('test_should_skip_segment_given_missing_start_or_text', () => {
    expect(
      diarizedSegments({ segments: [{ text: 'sin inicio' }, { start: 2 }] }),
    ).toEqual([]);
  });
});
