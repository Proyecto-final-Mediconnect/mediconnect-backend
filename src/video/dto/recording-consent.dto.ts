import { IsBoolean, IsString, MaxLength } from 'class-validator';

export class RecordingConsentDto {
  @IsBoolean()
  accepted!: boolean;

  /** La versión del texto que se le mostró al paciente. */
  @IsString()
  @MaxLength(20)
  version!: string;
}
