import { Prisma } from '../../generated/prisma/client';
import type { CommissionService } from '../commission/commission.service';
import { PUBLIC_CONFIG } from './public-config';
import { PublicConfigController } from './public-config.controller';

describe('PublicConfigController', () => {
  it('test_should_expose_commission_from_platform_settings_given_get_config', async () => {
    const commission = {
      settings: jest.fn().mockResolvedValue({
        firstPercent: new Prisma.Decimal(10),
        followUpPercent: new Prisma.Decimal('5.5'),
        debtRecoveryCapPercent: new Prisma.Decimal(50),
        debtDelistDays: 30,
      }),
    };
    const controller = new PublicConfigController(
      commission as unknown as CommissionService,
    );

    const config = await controller.get();

    expect(config).toMatchObject(PUBLIC_CONFIG);
    // Solo los porcentajes: la deuda y la baja no son públicas.
    expect(config.commission).toEqual({
      firstConsultationPercent: 10,
      followUpPercent: 5.5,
      paidBy: 'PROFESIONAL',
    });
  });
});
