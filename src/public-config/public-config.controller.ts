import { Controller, Get, Header } from '@nestjs/common';
import { CommissionService } from '../commission/commission.service';
import {
  PUBLIC_CONFIG,
  paymentsSplitConfig,
  type PublicConfig,
} from './public-config';

/**
 * `GET /config` — las reglas de negocio que muestran la web y la app (ENG-229).
 *
 * Pública y sin `JwtAuthGuard`: la landing y el registro también las usan, y no
 * dice nada de nadie. Es lo único de la API que se puede cachear (cinco
 * minutos): cambia con un deploy o, la comisión (ENG-210), al cambiar
 * `platform_settings`, que afecta solo a las reservas nuevas.
 */
@Controller('config')
export class PublicConfigController {
  constructor(private readonly commission: CommissionService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  async get(): Promise<PublicConfig> {
    const settings = await this.commission.settings();
    return {
      ...PUBLIC_CONFIG,
      commission: {
        firstConsultationPercent: settings.firstPercent.toNumber(),
        followUpPercent: settings.followUpPercent.toNumber(),
        paidBy: 'PROFESIONAL',
      },
      paymentsSplit: paymentsSplitConfig(),
    };
  }
}
