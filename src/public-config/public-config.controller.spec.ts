import { Prisma } from '../../generated/prisma/client';
import type { CommissionService } from '../commission/commission.service';
import { PUBLIC_CONFIG, paymentsSplitConfig } from './public-config';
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

  it('test_should_expose_payments_split_given_get_config', async () => {
    const commission = {
      settings: jest.fn().mockResolvedValue({
        firstPercent: new Prisma.Decimal(10),
        followUpPercent: new Prisma.Decimal(10),
      }),
    };
    const controller = new PublicConfigController(
      commission as unknown as CommissionService,
    );

    const config = await controller.get();

    expect(config.paymentsSplit).toEqual(paymentsSplitConfig());
  });
});

/** ENG-255 — el split y su fecha de activación, tal como los ve la web. */
describe('paymentsSplitConfig', () => {
  it('test_should_report_disabled_without_date_given_empty_env', () => {
    expect(paymentsSplitConfig({})).toEqual({
      enabled: false,
      startsAt: null,
    });
  });

  it('test_should_report_start_date_given_payments_split_starts_at', () => {
    expect(
      paymentsSplitConfig({
        PAYMENTS_SPLIT_ENABLED: 'false',
        PAYMENTS_SPLIT_STARTS_AT: '2027-01-15',
      }),
    ).toEqual({ enabled: false, startsAt: '2027-01-15T03:00:00.000Z' });
  });

  it('test_should_report_enabled_given_payments_split_enabled', () => {
    expect(
      paymentsSplitConfig({ PAYMENTS_SPLIT_ENABLED: 'true' }).enabled,
    ).toBe(true);
  });
});
