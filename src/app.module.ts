import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { SentryGlobalFilter, SentryModule } from '@sentry/nestjs/setup';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AdminModule } from './admin/admin.module';
import { AppointmentsModule } from './appointments/appointments.module';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { ConversationsModule } from './conversations/conversations.module';
import { ClinicalRecordsModule } from './clinical-records/clinical-records.module';
import { AiSummariesModule } from './ai-summaries/ai-summaries.module';
import { StudyDraftsModule } from './study-drafts/study-drafts.module';
import { ReviewsModule } from './reviews/reviews.module';
import { RequestLoggerMiddleware } from './common/middleware/request-logger.middleware';
import { ClientIpThrottlerGuard } from './common/throttler/client-ip-throttler.guard';
import { canjeGlobalThrottler } from './medipass/canje-global-throttle.decorator';
import { validate } from './config/env.validation';
import { HealthModule } from './health/health.module';
import { JobsModule } from './jobs/jobs.module';
import { LegalModule } from './legal/legal.module';
import { MediPassModule } from './medipass/medipass.module';
import { PatientsModule } from './patients/patients.module';
import { PaymentsModule } from './payments/payments.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { PrismaModule } from './prisma/prisma.module';
import { PrivacyModule } from './privacy/privacy.module';
import { PublicConfigModule } from './public-config/public-config.module';
import { ProfessionalsModule } from './professionals/professionals.module';
import { SchedulesModule } from './schedules/schedules.module';
import { SupabaseModule } from './supabase/supabase.module';
import { UserModule } from './user/user.module';
import { VideoModule } from './video/video.module';

@Module({
  imports: [
    // Primero en la lista: registra el contexto de Sentry para el resto de los
    // módulos. Sin `SENTRY_DSN` el SDK está inactivo y esto es un no-op.
    SentryModule.forRoot(),
    ConfigModule.forRoot({ isGlobal: true, validate }),
    // Límite laxo por default (no molesta el uso normal); rutas puntuales
    // como POST /auth/refresh lo endurecen con @Throttle — ver
    // docs/security/refresh-token-reuse-risk-plan.md (mitigación de reuso de
    // refresh tokens no detectado por Supabase).
    ThrottlerModule.forRoot([
      { name: 'default', ttl: 60_000, limit: 60 },
      // Techo **global** del canje del MediPass (ENG-170, hallazgo 2 de
      // ENG-105). El límite de 10/min del canje es por IP, y el ataque que
      // importa es distribuido: con una botnet de 10.000 IPs son 100.000
      // intentos por minuto. El detalle está en el módulo.
      canjeGlobalThrottler,
    ]),
    PrismaModule,
    CryptoModule,
    SupabaseModule,
    LegalModule,
    AuthModule,
    CatalogModule,
    UserModule,
    PrivacyModule,
    HealthModule,
    ProfessionalsModule,
    PatientsModule,
    VideoModule,
    AdminModule,
    SchedulesModule,
    AppointmentsModule,
    ClinicalRecordsModule,
    AiSummariesModule,
    StudyDraftsModule,
    ReviewsModule,
    MediPassModule,
    ConversationsModule,
    PaymentsModule,
    PublicConfigModule,
    JobsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Por IP real del cliente, no por la IP de salida de Cloudflare (ENG-84).
    { provide: APP_GUARD, useClass: ClientIpThrottlerGuard },
    // Captura las excepciones que atraviesan el ciclo de vida de Nest. Sin este
    // filtro solo se reportarían los errores que escapan del framework.
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(RequestLoggerMiddleware)
      .exclude({ path: 'health', method: RequestMethod.GET })
      .forRoutes('*');
  }
}
