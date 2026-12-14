import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

/** La pista de respaldo con la voz del paciente (ENG-268). */
export const BACKUP_TRACK = 'PACIENTE_RESPALDO';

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

  /**
   * Hace cuánto empezó la grabación de este fragmento. No depende del reloj del
   * navegador. Igual que `sequence`, lo manda el cliente: un participante puede
   * correr su pista en el tiempo. Alcanza para un borrador que el profesional
   * revisa antes de guardarlo.
   */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_AUDIO_AGE_MS)
  ageMs!: number;

  /**
   * La grabación (un `MediaRecorder`) a la que pertenece. Con la consulta
   * abierta en dos pestañas, separa las dos grabaciones de la misma pista. La
   * web anterior no lo manda.
   */
  @IsOptional()
  @IsUUID()
  recordingId?: string;

  /**
   * ENG-268 — `PACIENTE_RESPALDO`: el navegador del profesional sube la voz del
   * paciente tal como llega por la llamada. Es el respaldo para cuando el
   * paciente no graba su micrófono (entra desde la app o desde un iPhone). Solo
   * lo puede mandar el profesional; sin este campo, la pista es la de quien sube.
   */
  @IsOptional()
  @IsIn([BACKUP_TRACK])
  track?: typeof BACKUP_TRACK;
}
