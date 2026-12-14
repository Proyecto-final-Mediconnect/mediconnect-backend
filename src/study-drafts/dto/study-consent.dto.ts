import { IsBoolean, IsString, MaxLength } from 'class-validator';

/** Igual que `RecordingConsentDto` (ENG-125). */
export class StudyConsentDto {
  @IsBoolean()
  accepted!: boolean;

  /** La versión del texto que se le mostró al paciente. */
  @IsString()
  @MaxLength(20)
  version!: string;
}
