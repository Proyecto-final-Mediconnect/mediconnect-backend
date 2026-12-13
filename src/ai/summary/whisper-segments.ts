/**
 * Ajustes de la transcripción con OpenAI.
 *
 * Con `gpt-4o-transcribe-diarize` (el modelo por defecto) solo aplica
 * `keepReadableSegments`: ese modelo no acepta prompt ni devuelve los
 * indicadores de silencio. El resto es para `whisper-1`, que queda de respaldo.
 *
 * - `TRANSCRIPTION_PROMPT`: Whisper lo toma como el texto que vino antes del
 *   audio. Le marca el contexto (consulta médica en español rioplatense) y el
 *   vocabulario, para que escriba bien medicamentos, dosis y valores. No lleva
 *   nada del paciente ni de la consulta: es el mismo para todas.
 * - `keepSpokenSegments`: Whisper sobre silencio o ruido a veces "inventa"
 *   frases (en otro idioma, repetidas o copiando el prompt). Se descartan con
 *   los mismos indicadores que usa el propio Whisper para decidir que un tramo
 *   es silencio, más dos chequeos que esos indicadores no cubren.
 */
import type { TrackSegment } from './transcript';

export const TRANSCRIPTION_PROMPT =
  'Consulta médica por videollamada, en español de Argentina. Hablan de síntomas, antecedentes, estudios y medicación: ibuprofeno 400 mg cada 8 horas, paracetamol 1 g, amoxicilina 500 mg, enalapril, losartán, presión arterial 120/80, glucemia, hemograma.';

/** Lo que se usa de cada segmento de `verbose_json`. */
export interface WhisperSegment {
  start: number;
  text: string;
  no_speech_prob: number;
  avg_logprob: number;
  compression_ratio: number;
}

// Los umbrales por defecto de Whisper.
/** Probabilidad de silencio a partir de la cual el tramo es sospechoso. */
const NO_SPEECH_THRESHOLD = 0.6;
/** Confianza media por debajo de la cual un tramo sospechoso se descarta. */
const LOGPROB_THRESHOLD = -1;
/** Texto tan repetitivo que se comprime de más: el modelo quedó en un bucle. */
const COMPRESSION_RATIO_THRESHOLD = 2.4;
/** Más corto que esto, un pedazo del prompt puede ser una frase real (una dosis). */
const MIN_ECHO_LENGTH = 40;

const LETTER = /\p{L}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const NORMALIZED_PROMPT = normalize(TRANSCRIPTION_PROMPT);

/** Silencio según Whisper: probable silencio y además poca confianza. */
function isSilence(segment: WhisperSegment): boolean {
  return (
    segment.no_speech_prob > NO_SPEECH_THRESHOLD &&
    segment.avg_logprob < LOGPROB_THRESHOLD
  );
}

/** Letras de otro alfabeto (cirílico, chino…): en una consulta en español no hay. */
function hasForeignScript(text: string): boolean {
  return [...text].some(
    (char) => LETTER.test(char) && !LATIN_LETTER.test(char),
  );
}

/** El tramo repite el prompt: pasa cuando el audio es silencio. */
function echoesPrompt(text: string): boolean {
  const normalized = normalize(text);
  return (
    normalized.length >= MIN_ECHO_LENGTH &&
    NORMALIZED_PROMPT.includes(normalized)
  );
}

/** Texto que se puede leer: no vacío y sin letras de otro alfabeto. */
function isReadable(text: string): boolean {
  return text.trim() !== '' && !hasForeignScript(text);
}

/** Lo mínimo que se filtra con cualquier modelo. */
export function keepReadableSegments(
  segments: { start: number; text: string }[],
): TrackSegment[] {
  return segments
    .filter((segment) => isReadable(segment.text))
    .map((segment) => ({ startSec: segment.start, text: segment.text }));
}

export function keepSpokenSegments(segments: WhisperSegment[]): TrackSegment[] {
  return keepReadableSegments(
    segments.filter(
      (segment) =>
        !isSilence(segment) &&
        segment.compression_ratio <= COMPRESSION_RATIO_THRESHOLD &&
        !echoesPrompt(segment.text),
    ),
  );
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
