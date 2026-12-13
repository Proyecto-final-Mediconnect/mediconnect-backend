// ENG-214 — Transcripción de cada pista con OpenAI (ADR-020, punto 3).
//
// El audio identifica (la voz), así que no se puede seudonimizar: lo cubren el
// consentimiento, que la API de OpenAI no entrena con los datos y que el audio
// se borra apenas se guarda la transcripción.
//
// Modelo `gpt-4o-transcribe-diarize`, fijo: transcribe mucho mejor que
// `whisper-1` (ruido, cortes, términos médicos) y, con `diarized_json`, devuelve
// cada tramo con su segundo, que hace falta para intercalar las dos pistas en
// orden. Cada pista es una sola voz, así que la etiqueta de hablante no se usa.
// Pide `chunking_strategy: 'auto'` (obligatorio con más de 30 s de audio).
//
// Al proveedor no va ningún identificador: ni el id de la consulta ni el del
// paciente. El nombre del archivo es fijo.

import OpenAI, { toFile } from 'openai';
import { PipelineError } from '../src/ai/summary/pipeline-error';
import type {
  AudioTrack,
  Transcriber,
} from '../src/ai/summary/summary-pipeline';
import type { TrackSegment } from '../src/ai/summary/transcript';
import {
  diarizedSegments,
  keepReadableSegments,
} from '../src/ai/summary/transcription-segments';

export const TRANSCRIPTION_MODEL = 'gpt-4o-transcribe-diarize';

export class OpenAITranscriber implements Transcriber {
  readonly name = `openai:${TRANSCRIPTION_MODEL}`;

  constructor(private readonly client: OpenAI) {}

  async transcribe(track: AudioTrack): Promise<TrackSegment[]> {
    const file = await toFile(track.audio, `pista.${track.extension}`, {
      type: `audio/${track.extension}`,
    });

    try {
      const result = await this.client.audio.transcriptions.create({
        file,
        model: TRANSCRIPTION_MODEL,
        language: 'es',
        response_format: 'diarized_json',
        chunking_strategy: 'auto',
      });
      return keepReadableSegments(diarizedSegments(result));
    } catch (err) {
      throw toPipelineError(err);
    }
  }
}

/** Reintentar sirve con un límite o una caída; no con una clave mala. */
function toPipelineError(err: unknown): PipelineError {
  if (err instanceof OpenAI.APIConnectionError) {
    return new PipelineError('TRANSCRIPCION_FALLO', true, 'sin conexión');
  }
  if (err instanceof OpenAI.APIError) {
    const status = err.status ?? 0;
    const retryable = status === 408 || status === 429 || status >= 500;
    return new PipelineError(
      'TRANSCRIPCION_FALLO',
      retryable,
      `HTTP ${status}`,
    );
  }
  return new PipelineError('TRANSCRIPCION_FALLO', true, (err as Error)?.name);
}
