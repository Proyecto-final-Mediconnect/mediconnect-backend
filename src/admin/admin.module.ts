import { Module } from '@nestjs/common';
import { ProfessionalDebtsModule } from '../professional-debts/professional-debts.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { ProfessionalsModule } from '../professionals/professionals.module';
import { AdminController } from './admin.controller';
import { AdminEarningsService } from './admin-earnings.service';
import { AdminService } from './admin.service';
import { LicenseRegistryModule } from './license-registry/license-registry.module';
import { PlatformSettingsService } from './platform-settings.service';
import { PlatformStatsService } from './platform-stats.service';
import { ProfessionalSuspensionService } from './professional-suspension.service';

@Module({
  // AuthModule exporta JwtAuthGuard y RolesGuard; NotificationsModule, los
  // avisos; PaymentsModule, el reembolso y el link de pago de la suspensión;
  // ProfessionalsModule, la actividad. Prisma llega por el PrismaModule global.
  imports: [
    AuthModule,
    LicenseRegistryModule,
    NotificationsModule,
    PaymentsModule,
    ProfessionalDebtsModule,
    ProfessionalsModule,
  ],
  controllers: [AdminController],
  providers: [
    AdminService,
    AdminEarningsService,
    ProfessionalSuspensionService,
    PlatformStatsService,
    PlatformSettingsService,
  ],
})
export class AdminModule {}
