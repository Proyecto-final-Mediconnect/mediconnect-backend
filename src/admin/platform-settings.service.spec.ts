import { InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { PlatformSettingsService } from './platform-settings.service';

const ADMIN = '99999999-9999-4999-8999-999999999999';

const SETTINGS_ROW = {
  id: 1,
  commission_first_percent: new Prisma.Decimal(10),
  commission_followup_percent: new Prisma.Decimal(5),
  debt_recovery_cap_percent: new Prisma.Decimal(50),
  debt_delist_days: 30,
  updated_at: new Date('2026-12-01T12:00:00Z'),
};

describe('PlatformSettingsService (ENG-258)', () => {
  let prisma: {
    platformSettings: { findUnique: jest.Mock; update: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let service: PlatformSettingsService;

  beforeEach(() => {
    prisma = {
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue(SETTINGS_ROW),
        update: jest
          .fn()
          .mockImplementation(({ data }: { data: object }) =>
            Promise.resolve({ ...SETTINGS_ROW, ...data }),
          ),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
      cb(prisma),
    );
    service = new PlatformSettingsService(prisma as unknown as PrismaService);
  });

  it('devuelve los valores vigentes como números', async () => {
    await expect(service.get()).resolves.toEqual({
      commissionFirstPercent: 10,
      commissionFollowupPercent: 5,
      debtRecoveryCapPercent: 50,
      debtDelistDays: 30,
      updatedAt: '2026-12-01T12:00:00.000Z',
    });
  });

  it('test_should_update_settings_and_audit_given_admin', async () => {
    const view = await service.update(ADMIN, {
      commissionFirstPercent: 12.5,
      commissionFollowupPercent: 5,
      debtDelistDays: 45,
    });

    expect(view).toMatchObject({
      commissionFirstPercent: 12.5,
      commissionFollowupPercent: 5,
      debtRecoveryCapPercent: 50,
      debtDelistDays: 45,
    });
    // Solo lo que cambió, el porcentaje como Decimal.
    expect(prisma.platformSettings.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        commission_first_percent: new Prisma.Decimal(12.5),
        debt_delist_days: 45,
        updated_at: expect.any(Date),
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        actor_id: ADMIN,
        action: 'PLATFORM_SETTINGS_UPDATED',
        resource_type: 'platform_settings',
        resource_id: null,
        metadata: {
          before: {
            commissionFirstPercent: 10,
            commissionFollowupPercent: 5,
            debtRecoveryCapPercent: 50,
            debtDelistDays: 30,
          },
          after: {
            commissionFirstPercent: 12.5,
            commissionFollowupPercent: 5,
            debtRecoveryCapPercent: 50,
            debtDelistDays: 45,
          },
        },
      },
    });
  });

  it('si nada cambia, no escribe ni audita', async () => {
    const view = await service.update(ADMIN, {
      commissionFirstPercent: 10,
      debtDelistDays: 30,
    });

    expect(view.commissionFirstPercent).toBe(10);
    expect(prisma.platformSettings.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('sin la fila de configuración da 500 y no audita', async () => {
    prisma.platformSettings.findUnique.mockResolvedValue(null);

    await expect(
      service.update(ADMIN, { commissionFirstPercent: 12 }),
    ).rejects.toThrow(InternalServerErrorException);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
