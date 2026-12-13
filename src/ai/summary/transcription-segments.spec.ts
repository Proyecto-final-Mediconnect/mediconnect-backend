import {
  diarizedSegments,
  keepReadableSegments,
} from './transcription-segments';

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
