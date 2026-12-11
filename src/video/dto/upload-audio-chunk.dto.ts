import { Type } from 'class-transformer';
import { IsInt, Max, Min } from 'class-validator';

/** Décimas de segundo desde que abre la sala: cubre varios días. */
export const MAX_AUDIO_SEQUENCE = 10_000_000;

/** Nadie graba más que esto de corrido. */
export const MAX_AUDIO_AGE_MS = 4 * 3_600_000;

export class UploadAudioChunkDto {
  /** Orden del fragmento dentro de la pista. Un reintento repite el número. */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_AUDIO_SEQUENCE)
  sequence!: number;

  /** Hace cuánto empezó la grabación de este fragmento. No depende del reloj del navegador. */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_AUDIO_AGE_MS)
  ageMs!: number;
}
