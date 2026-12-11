import { Type } from 'class-transformer';
import { IsIn, IsInt, Max, Min } from 'class-validator';

/** Un fragmento por minuto: 240 cubre cuatro horas por pista. */
export const MAX_AUDIO_SEQUENCE = 239;

export class UploadAudioChunkDto {
  @IsIn(['PROFESIONAL', 'PACIENTE'])
  track!: 'PROFESIONAL' | 'PACIENTE';

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_AUDIO_SEQUENCE)
  sequence!: number;
}
