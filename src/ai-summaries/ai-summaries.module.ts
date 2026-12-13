import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ClinicalRecordsModule } from '../clinical-records/clinical-records.module';
import { AiPipelineDispatcher } from './ai-pipeline.dispatcher';
import { AiSummariesController } from './ai-summaries.controller';
import { AiSummariesService } from './ai-summaries.service';
import { AiSummaryQueueService } from './ai-summary-queue.service';

/**
 * IA clínica (EP-07, ENG-214, ADR-020).
 *
 * El pipeline (transcribir, seudonimizar, resumir) corre en GitHub Actions
 * (`ai-pipeline/`); este módulo es la parte del backend: la revisión del
 * profesional, la cola (encolar, disparar el workflow) y la retención.
 */
@Module({
  imports: [AuthModule, ClinicalRecordsModule],
  controllers: [AiSummariesController],
  providers: [AiSummariesService, AiSummaryQueueService, AiPipelineDispatcher],
  exports: [AiSummaryQueueService, AiPipelineDispatcher],
})
export class AiSummariesModule {}
