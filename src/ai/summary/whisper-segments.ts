/**
 * Ajustes de la transcripción con Whisper (`whisper-1`).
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

export function keepSpokenSegments(segments: WhisperSegment[]): TrackSegment[] {
  return segments
    .filter(
      (segment) =>
        segment.text.trim() !== '' &&
        !isSilence(segment) &&
        segment.compression_ratio <= COMPRESSION_RATIO_THRESHOLD &&
        !hasForeignScript(segment.text) &&
        !echoesPrompt(segment.text),
    )
    .map((segment) => ({ startSec: segment.start, text: segment.text }));
}
