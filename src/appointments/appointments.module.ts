import { Module } from '@nestjs/common';
import { CommissionModule } from '../commission/commission.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { ProfessionalsModule } from '../professionals/professionals.module';
import { VideoModule } from '../video/video.module';
import { AppointmentClosingService } from './appointment-closing.service';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsService } from './appointments.service';
import { AvailabilityController } from './availability.controller';
import { ProfessionalCancellationService } from './professional-cancellation.service';
import { UnpaidReleaseService } from './unpaid-release.service';

import { AppointmentCalendarController } from './appointment-calendar.controller';
import { AppointmentCalendarService } from './appointment-calendar.service';
@Module({
  // PaymentsModule, para vencer el link de pago al cancelar; NotificationsModule,
  // para avisarle al profesional (ENG-69). Ninguno importa este módulo, así que
  // no hay ciclo. VideoModule, por DailyService: al finalizar a mano se borra la
  // sala (VideoModule no importa este módulo).
  imports: [
    CommissionModule,
    PaymentsModule,
    NotificationsModule,
    ProfessionalsModule,
    VideoModule,
  ],
  controllers: [
    AvailabilityController,
    AppointmentsController,
    AppointmentCalendarController,
  ],
  providers: [
    AppointmentsService,
    AppointmentCalendarService,
    UnpaidReleaseService,
    AppointmentClosingService,
    ProfessionalCancellationService,
  ],
  // ENG-56 (videoconsulta) y ENG-55 (ver mis turnos) van a necesitar leer turnos;
  // se exporta para que no reimplementen el acceso.
  // UnpaidReleaseService y AppointmentClosingService, para los jobs de ENG-101
  // y ENG-189 (JobsModule).
  exports: [
    AppointmentsService,
    UnpaidReleaseService,
    AppointmentClosingService,
    ProfessionalCancellationService,
  ],
})
export class AppointmentsModule {}
