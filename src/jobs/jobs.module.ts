import { Module } from '@nestjs/common';
import { LicenseRegistryModule } from '../admin/license-registry/license-registry.module';
import { AiSummariesModule } from '../ai-summaries/ai-summaries.module';
import { AppointmentsModule } from '../appointments/appointments.module';
import { MediPassModule } from '../medipass/medipass.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { StudyDraftsModule } from '../study-drafts/study-drafts.module';
import { JobRunnerService } from './job-runner.service';
import { JobSecretGuard } from './job-secret.guard';
import { JobsController } from './jobs.controller';

/** Endpoints que dispara el scheduler externo (ver `JobsController`). */
@Module({
  imports: [
    LicenseRegistryModule,
    AiSummariesModule,
    AppointmentsModule,
    NotificationsModule,
    MediPassModule,
    PaymentsModule,
    StudyDraftsModule,
  ],
  controllers: [JobsController],
  providers: [JobSecretGuard, JobRunnerService],
})
export class JobsModule {}
