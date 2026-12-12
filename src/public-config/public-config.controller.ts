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
 * dice nada de nadie. La comisión (ENG-210) la cambia el administrador desde
 * el panel (ENG-258), así que no se cachea por tiempo: `no-cache` obliga a
 * revalidar y, con el ETag que pone Express, si no cambió vuelve un 304 vacío.
 */
@Controller('config')
export class PublicConfigController {
  constructor(private readonly commission: CommissionService) {}

  @Get()
  @Header('Cache-Control', 'public, no-cache')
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
