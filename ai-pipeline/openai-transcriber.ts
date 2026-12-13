// ENG-214 — Transcripción de cada pista con OpenAI (ADR-020, punto 3).
//
// El audio identifica (la voz), así que no se puede seudonimizar: lo cubren el
// consentimiento, que la API de OpenAI no entrena con los datos y que el audio
// se borra apenas se guarda la transcripción.
//
// Modelo por defecto `whisper-1`: mismo precio que `gpt-4o-transcribe`
// (USD 0,006/min) y es el que devuelve los segmentos con su segundo
// (`verbose_json`), que hacen falta para intercalar las dos pistas en orden.
// Con otro modelo (`OPENAI_TRANSCRIPTION_MODEL`) cada pista vuelve como un solo
// bloque y la transcripción queda por hablante, no intercalada.
//
// Al proveedor no va ningún identificador: ni el id de la consulta ni el del
// paciente. El nombre del archivo es fijo y el prompt es el mismo para todas.
//
// `temperature: 0` y el prompt de contexto bajan las frases inventadas; las que
// igual aparecen sobre el silencio se descartan con `keepSpokenSegments`.

import OpenAI, { toFile } from 'openai';
import { PipelineError } from '../src/ai/summary/pipeline-error';
import type {
  AudioTrack,
  Transcriber,
} from '../src/ai/summary/summary-pipeline';
import type { TrackSegment } from '../src/ai/summary/transcript';
import {
  keepSpokenSegments,
  TRANSCRIPTION_PROMPT,
} from '../src/ai/summary/whisper-segments';

export const DEFAULT_TRANSCRIPTION_MODEL = 'whisper-1';

export class OpenAITranscriber implements Transcriber {
  readonly name: string;

  constructor(
    private readonly client: OpenAI,
    private readonly model: string = DEFAULT_TRANSCRIPTION_MODEL,
  ) {
    this.name = `openai:${model}`;
  }

  async transcribe(track: AudioTrack): Promise<TrackSegment[]> {
    const file = await toFile(track.audio, `pista.${track.extension}`, {
      type: `audio/${track.extension}`,
    });

    try {
      if (this.model === 'whisper-1') {
        const result = await this.client.audio.transcriptions.create({
          file,
          model: this.model,
          language: 'es',
          prompt: TRANSCRIPTION_PROMPT,
          temperature: 0,
          response_format: 'verbose_json',
          timestamp_granularities: ['segment'],
        });
        return keepSpokenSegments(result.segments ?? []);
      }

      const result = await this.client.audio.transcriptions.create({
        file,
        model: this.model,
        language: 'es',
        prompt: TRANSCRIPTION_PROMPT,
        temperature: 0,
        response_format: 'json',
      });
      return [{ startSec: 0, text: result.text }];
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
