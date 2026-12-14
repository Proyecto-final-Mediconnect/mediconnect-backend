import { Module } from '@nestjs/common';
import { AiSummariesModule } from '../ai-summaries/ai-summaries.module';
import { AuthModule } from '../auth/auth.module';
import { ClinicalRecordsModule } from '../clinical-records/clinical-records.module';
import { StudyConsentController } from './study-consent.controller';
import { StudyConsentService } from './study-consent.service';
import { StudyDraftsController } from './study-drafts.controller';
import { StudyDraftsService } from './study-drafts.service';

/**
 * Borrador de HC a partir de un estudio en PDF, con IA. El pipeline (extraer el
 * texto, seudonimizar, llamar al modelo) corre en GitHub Actions (`ai-pipeline/`)
 * con el mismo workflow que los resúmenes de consulta; acá está la parte del
 * profesional y la retención.
 */
@Module({
  imports: [AuthModule, ClinicalRecordsModule, AiSummariesModule],
  controllers: [StudyDraftsController, StudyConsentController],
  providers: [StudyDraftsService, StudyConsentService],
  exports: [StudyDraftsService],
})
export class StudyDraftsModule {}
