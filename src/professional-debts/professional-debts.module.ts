import { Module } from '@nestjs/common';
import { CommissionModule } from '../commission/commission.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProfessionalDebtsService } from './professional-debts.service';

/** ENG-210 — Deudas del profesional con la plataforma (ADR-019 §5). */
@Module({
  imports: [CommissionModule, NotificationsModule],
  providers: [ProfessionalDebtsService],
  exports: [ProfessionalDebtsService],
})
export class ProfessionalDebtsModule {}
