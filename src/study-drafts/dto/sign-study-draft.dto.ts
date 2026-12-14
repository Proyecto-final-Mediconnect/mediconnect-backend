import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { STUDY_LIMITS } from '../../ai/study/study-draft';
import { trimmed } from '../../clinical-records/dto/clinical-entry-content.dto';

/** Un resultado del estudio, tal como lo deja el profesional. */
export class StudyResultDto {
  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'Cada resultado tiene que decir qué se midió' })
  @MaxLength(STUDY_LIMITS.analyte)
  analyte!: string;

  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'Cada resultado tiene que tener un valor' })
  @MaxLength(STUDY_LIMITS.value)
  value!: string;

  @trimmed()
  @IsOptional()
  @IsString()
  @MaxLength(STUDY_LIMITS.unit)
  unit?: string;

  @trimmed()
  @IsOptional()
  @IsString()
  @MaxLength(STUDY_LIMITS.referenceRange)
  referenceRange?: string;
}

/**
 * El borrador revisado que firma el profesional. Es lo que entra a la HC (como
 * un asiento de tipo ESTUDIO), no lo que propuso la IA: el profesional lo
 * comparó con el PDF y lo corrigió.
 */
export class SignStudyDraftDto {
  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'El tipo de estudio es obligatorio' })
  @MaxLength(STUDY_LIMITS.studyType)
  studyType!: string;

  @trimmed()
  @IsOptional()
  @IsString()
  @MaxLength(STUDY_LIMITS.date)
  date?: string;

  /** El laboratorio o la institución que hizo el estudio. */
  @trimmed()
  @IsOptional()
  @IsString()
  @MaxLength(STUDY_LIMITS.institution)
  institution?: string;

  @IsArray()
  @ArrayMaxSize(STUDY_LIMITS.results)
  @ValidateNested({ each: true })
  @Type(() => StudyResultDto)
  results!: StudyResultDto[];

  @trimmed()
  @IsOptional()
  @IsString()
  @MaxLength(STUDY_LIMITS.conclusion)
  conclusion?: string;
}
