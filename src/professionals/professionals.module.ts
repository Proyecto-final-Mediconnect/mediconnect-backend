import { Module } from '@nestjs/common';
import { CommissionModule } from '../commission/commission.module';
import { ProfessionalDebtsModule } from '../professional-debts/professional-debts.module';
import { CancellationPolicyService } from './cancellation-policy.service';
import { EarningsService } from './earnings.service';
import { ProfessionalStatsService } from './professional-stats.service';
import { MyPatientsService } from './my-patients.service';
import { ProfessionalsController } from './professionals.controller';
import { ProfessionalsService } from './professionals.service';
import { PublicProfessionalsController } from './public-professionals.controller';
import { PublicProfessionalsService } from './public-professionals.service';
import { SpecialtiesController } from './specialties.controller';
import { ReviewsModule } from '../reviews/reviews.module';

@Module({
  // El promedio de reseñas del perfil público (ENG-82).
  imports: [ReviewsModule, ProfessionalDebtsModule, CommissionModule],
  // ProfessionalsController va primero: sus rutas estáticas `/me` se registran
  // antes que `professionals/:id` del controller público, evitando que "me"
  // sea interpretado como un id.
  controllers: [
    ProfessionalsController,
    SpecialtiesController,
    PublicProfessionalsController,
  ],
  providers: [
    ProfessionalsService,
    PublicProfessionalsService,
    CancellationPolicyService,
    EarningsService,
    ProfessionalStatsService,
    MyPatientsService,
  ],
  // ENG-65 (reembolsos) necesita la política para saber cuánto devolver.
  // ProfessionalStatsService: el detalle de un profesional en el panel del
  // administrador (ENG-241) muestra la misma actividad que "Mi actividad".
  exports: [CancellationPolicyService, ProfessionalStatsService],
})
export class ProfessionalsModule {}
