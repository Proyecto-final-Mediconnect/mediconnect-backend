/**
 * ENG-214 — La transcripción de la consulta (ADR-020, punto 3).
 *
 * Cada pista (profesional y paciente) se transcribe por separado y después se
 * unen por marca de tiempo: así se sabe quién dijo cada cosa sin pagar
 * diarización. Cada participante graba la suya (ENG-125), y el
 * desfase de cada grabación ya viene sumado a sus segundos.
 *
 * Sin dependencias: lo importa el pipeline que corre en GitHub Actions.
 */

export type Speaker = 'PROFESIONAL' | 'PACIENTE';

/** Un tramo de una pista, como lo devuelve el proveedor de transcripción. */
export interface TrackSegment {
  /** Segundo, desde el inicio de la pista, en que empieza. */
  startSec: number;
  text: string;
}

export interface TranscriptSegment extends TrackSegment {
  speaker: Speaker;
}

/** Lo que se guarda (cifrado) en `consultation_summaries.transcript`. */
export interface Transcript {
  version: 1;
  segments: TranscriptSegment[];
}

const SPEAKER_LABEL: Readonly<Record<Speaker, string>> = {
  PROFESIONAL: 'Profesional',
  PACIENTE: 'Paciente',
};

/**
 * Une las pistas en orden de tiempo. Si dos tramos empiezan en el mismo
 * segundo, va primero el del profesional (suele ser la pregunta). Descarta los
 * tramos vacíos.
 */
export function mergeTracks(
  tracks: Partial<Record<Speaker, TrackSegment[]>>,
): Transcript {
  const order: Speaker[] = ['PROFESIONAL', 'PACIENTE'];
  const segments: TranscriptSegment[] = order
    .flatMap((speaker) =>
      (tracks[speaker] ?? []).map((segment) => ({
        speaker,
        startSec: Math.max(0, segment.startSec),
        text: segment.text.trim(),
      })),
    )
    .filter((segment) => segment.text.length > 0)
    // `sort` es estable: a igual segundo queda el orden de `order`.
    .sort((a, b) => a.startSec - b.startSec);

  return { version: 1, segments };
}

/** `[mm:ss] Profesional: …`, una línea por tramo. Es lo que lee el modelo. */
export function renderTranscript(transcript: Transcript): string {
  return transcript.segments
    .map(
      (segment) =>
        `[${clock(segment.startSec)}] ${SPEAKER_LABEL[segment.speaker]}: ${segment.text}`,
    )
    .join('\n');
}

/** Valida lo guardado. `null` si no tiene la forma esperada. */
export function parseTranscript(value: unknown): Transcript | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.segments)) return null;

  const segments: TranscriptSegment[] = [];
  for (const raw of record.segments as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return null;
    const segment = raw as Record<string, unknown>;
    if (
      (segment.speaker !== 'PROFESIONAL' && segment.speaker !== 'PACIENTE') ||
      typeof segment.startSec !== 'number' ||
      typeof segment.text !== 'string'
    ) {
      return null;
    }
    segments.push({
      speaker: segment.speaker,
      startSec: segment.startSec,
      text: segment.text,
    });
  }
  return { version: 1, segments };
}

function clock(totalSeconds: number): string {
  const seconds = Math.floor(totalSeconds);
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
