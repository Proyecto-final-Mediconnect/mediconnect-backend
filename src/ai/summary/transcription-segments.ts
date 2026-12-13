/**
 * Los tramos que devuelve `gpt-4o-transcribe-diarize` (`diarized_json`) y el
 * filtro mínimo antes de guardarlos.
 */
import type { TrackSegment } from './transcript';

const LETTER = /\p{L}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

/** Letras de otro alfabeto (cirílico, chino…): en una consulta en español no hay. */
function hasForeignScript(text: string): boolean {
  return [...text].some(
    (char) => LETTER.test(char) && !LATIN_LETTER.test(char),
  );
}

/** Se descartan los tramos vacíos o con letras de otro alfabeto. */
export function keepReadableSegments(
  segments: { start: number; text: string }[],
): TrackSegment[] {
  return segments
    .filter(
      (segment) =>
        segment.text.trim() !== '' && !hasForeignScript(segment.text),
    )
    .map((segment) => ({ startSec: segment.start, text: segment.text }));
}

/** Los tramos de `diarized_json`; el SDK tipa la respuesta como `json`. */
export function diarizedSegments(
  result: unknown,
): { start: number; text: string }[] {
  const segments = (result as { segments?: unknown }).segments;
  if (!Array.isArray(segments)) return [];
  return segments.flatMap((segment: { start?: unknown; text?: unknown }) =>
    typeof segment.start === 'number' && typeof segment.text === 'string'
      ? [{ start: segment.start, text: segment.text }]
      : [],
  );
}
