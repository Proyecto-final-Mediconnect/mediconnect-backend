import {
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { CommissionService } from '../commission/commission.service';
import type { ProfessionalAccountNoticesService } from '../notifications/professional-account-notices.service';
import type { PrismaService } from '../prisma/prisma.service';
import {
  DEBT_AUDIT_ACTIONS,
  ProfessionalDebtsService,
} from './professional-debts.service';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const NOW = new Date('2026-12-07T12:00:00Z');
const PRO = '22222222-2222-4222-8222-222222222222';
const ADMIN = '99999999-9999-4999-8999-999999999999';

const SETTINGS = {
  firstPercent: D(10),
  followUpPercent: D(5),
  debtRecoveryCapPercent: D(50),
  debtDelistDays: 30,
};

function refundRow(overrides: Record<string, unknown> = {}) {
  return {
    amount: D('18000.00'),
    status: 'RECHAZADO',
    payment: {
      model: 'SPLIT',
      commission_percent: D(10),
      appointment: { professional_id: PRO },
    },
    ...overrides,
  };
}

function debtRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'debt-1',
    amount: D(1000),
    balance: D(1000),
    status: 'ABIERTA',
    created_at: new Date('2026-11-01T12:00:00Z'),
    delist_at: new Date('2026-12-01T12:00:00Z'),
    settled_at: null,
    recoveries: [],
    ...overrides,
  };
}

describe('ProfessionalDebtsService (ENG-210, ADR-019 §5)', () => {
  let prisma: {
    refund: { findUnique: jest.Mock };
    professional: { findUnique: jest.Mock };
    professionalDebt: {
      create: jest.Mock;
      aggregate: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      updateMany: jest.Mock;
    };
    professionalDebtRecovery: { create: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let commission: { settings: jest.Mock };
  let notices: { debtRegistered: jest.Mock };
  let service: ProfessionalDebtsService;

  beforeEach(() => {
    prisma = {
      refund: { findUnique: jest.fn().mockResolvedValue(refundRow()) },
      professional: {
        findUnique: jest.fn().mockResolvedValue({ profile_id: PRO }),
      },
      professionalDebt: {
        create: jest.fn().mockResolvedValue({ id: 'debt-1' }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { balance: null } }),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      professionalDebtRecovery: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
      cb(prisma),
    );
    commission = { settings: jest.fn().mockResolvedValue(SETTINGS) };
    notices = { debtRegistered: jest.fn().mockResolvedValue(undefined) };
    service = new ProfessionalDebtsService(
      prisma as unknown as PrismaService,
      commission as unknown as CommissionService,
      notices as unknown as ProfessionalAccountNoticesService,
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('registerFromRefund', () => {
    it('test_should_register_professional_share_given_rejected_split_refund', async () => {
      const debt = await service.registerFromRefund('refund-1', NOW);

      expect(debt).toEqual({ id: 'debt-1' });
      const { data } = prisma.professionalDebt.create.mock.calls[0][0];
      expect(data).toMatchObject({
        professional_id: PRO,
        refund_id: 'refund-1',
        // 18000 − 10 % que devuelve la plataforma.
        amount: D(16200),
        balance: D(16200),
        // 30 días de `platform_settings`, congelados en la deuda.
        delist_at: new Date('2027-01-06T12:00:00Z'),
      });
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: DEBT_AUDIT_ACTIONS.registered,
          resource_type: 'professional_debts',
          resource_id: 'debt-1',
        }),
      });
      expect(notices.debtRegistered).toHaveBeenCalledWith(PRO, {
        id: 'debt-1',
        amount: 16200,
        delistAt: new Date('2027-01-06T12:00:00Z'),
        recoveryCapPercent: 50,
      });
    });

    it('test_should_not_register_given_centralized_payment', async () => {
      // El dinero estaba en la cuenta de la plataforma: no es del profesional.
      prisma.refund.findUnique.mockResolvedValue(
        refundRow({
          payment: {
            model: 'CENTRALIZADO',
            commission_percent: null,
            appointment: { professional_id: PRO },
          },
        }),
      );

      await expect(service.registerFromRefund('refund-1', NOW)).resolves.toBe(
        null,
      );
      expect(prisma.professionalDebt.create).not.toHaveBeenCalled();
    });

    it('test_should_not_register_given_charged_back_payment', async () => {
      // ENG-260: MercadoPago ya le retuvo el monto al profesional.
      prisma.refund.findUnique.mockResolvedValue(
        refundRow({
          payment: {
            model: 'SPLIT',
            status: 'CONTRACARGO',
            commission_percent: null,
            appointment: { professional_id: PRO },
          },
        }),
      );

      await expect(service.registerFromRefund('refund-1', NOW)).resolves.toBe(
        null,
      );
      expect(prisma.professionalDebt.create).not.toHaveBeenCalled();
    });

    it('test_should_not_register_given_refund_not_rejected', async () => {
      prisma.refund.findUnique.mockResolvedValue(
        refundRow({ status: 'PROCESADO' }),
      );

      await expect(service.registerFromRefund('refund-1', NOW)).resolves.toBe(
        null,
      );
      expect(prisma.professionalDebt.create).not.toHaveBeenCalled();
    });

    it('test_should_not_notify_twice_given_debt_already_registered', async () => {
      prisma.professionalDebt.create.mockRejectedValue({ code: 'P2002' });

      await expect(service.registerFromRefund('refund-1', NOW)).resolves.toBe(
        null,
      );
      expect(notices.debtRegistered).not.toHaveBeenCalled();
    });

    it('test_should_not_throw_given_database_error', async () => {
      prisma.refund.findUnique.mockRejectedValue(new Error('caída'));

      await expect(service.registerFromRefund('refund-1', NOW)).resolves.toBe(
        null,
      );
    });
  });

  describe('planRecovery', () => {
    it('test_should_plan_nothing_given_no_open_debt', async () => {
      await expect(service.planRecovery(PRO, '18000.00')).resolves.toEqual(
        D(0),
      );
      expect(commission.settings).not.toHaveBeenCalled();
    });

    it('test_should_cap_at_half_of_payment_given_large_debt', async () => {
      prisma.professionalDebt.aggregate.mockResolvedValue({
        _sum: { balance: D(16200) },
      });

      await expect(service.planRecovery(PRO, '18000.00')).resolves.toEqual(
        D(9000),
      );
    });

    it('test_should_plan_whole_balance_given_debt_below_cap', async () => {
      prisma.professionalDebt.aggregate.mockResolvedValue({
        _sum: { balance: D(1200) },
      });

      await expect(service.planRecovery(PRO, '18000.00')).resolves.toEqual(
        D(1200),
      );
    });
  });

  describe('applyRecovery', () => {
    const params = { professionalId: PRO, paymentId: 'pay-1', now: NOW };

    it('test_should_settle_oldest_and_reduce_next_given_recovery', async () => {
      prisma.professionalDebt.findMany.mockResolvedValue([
        { id: 'vieja', balance: D(1000) },
        { id: 'nueva', balance: D(5000) },
      ]);

      const applied = await service.applyRecovery(prisma as never, {
        ...params,
        max: D(2500),
      });

      expect(applied).toEqual(D(2500));
      expect(prisma.professionalDebt.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'vieja', status: 'ABIERTA', balance: D(1000) },
        data: { balance: D(0), status: 'SALDADA', settled_at: NOW },
      });
      expect(prisma.professionalDebt.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'nueva', status: 'ABIERTA', balance: D(5000) },
        data: { balance: D(3500), status: 'ABIERTA', settled_at: null },
      });
      expect(prisma.professionalDebtRecovery.create).toHaveBeenCalledTimes(2);
      expect(prisma.professionalDebtRecovery.create).toHaveBeenCalledWith({
        data: {
          debt_id: 'nueva',
          payment_id: 'pay-1',
          source: 'COBRO',
          amount: D(1500),
          created_at: NOW,
        },
      });
    });

    it('test_should_skip_debt_given_balance_changed_concurrently', async () => {
      prisma.professionalDebt.findMany.mockResolvedValue([
        { id: 'a', balance: D(1000) },
      ]);
      prisma.professionalDebt.updateMany.mockResolvedValue({ count: 0 });

      const applied = await service.applyRecovery(prisma as never, {
        ...params,
        max: D(1000),
      });

      expect(applied).toEqual(D(0));
      expect(prisma.professionalDebtRecovery.create).not.toHaveBeenCalled();
    });

    it('test_should_not_query_given_zero_max', async () => {
      await service.applyRecovery(prisma as never, { ...params, max: 0 });

      expect(prisma.professionalDebt.findMany).not.toHaveBeenCalled();
    });
  });

  describe('settleManually', () => {
    it('test_should_settle_whole_balance_and_audit_given_open_debt', async () => {
      prisma.professionalDebt.findUnique.mockResolvedValue({
        status: 'ABIERTA',
        balance: D(700),
        professional_id: PRO,
      });
      prisma.professionalDebt.findUniqueOrThrow.mockResolvedValue(
        debtRow({
          balance: D(0),
          status: 'SALDADA',
          settled_at: NOW,
          recoveries: [
            {
              id: 'rec-1',
              source: 'PAGO_MANUAL',
              amount: D(700),
              created_at: NOW,
              payment_id: null,
              note: 'Transferencia del 05/12',
            },
          ],
        }),
      );

      const view = await service.settleManually(
        ADMIN,
        'debt-1',
        'Transferencia del 05/12',
        NOW,
      );

      expect(prisma.professionalDebt.updateMany).toHaveBeenCalledWith({
        where: { id: 'debt-1', status: 'ABIERTA', balance: D(700) },
        data: { balance: 0, status: 'SALDADA', settled_at: NOW },
      });
      expect(prisma.professionalDebtRecovery.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          source: 'PAGO_MANUAL',
          amount: D(700),
          recorded_by: ADMIN,
        }),
      });
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actor_id: ADMIN,
          action: DEBT_AUDIT_ACTIONS.settledManually,
        }),
      });
      expect(view).toMatchObject({
        status: 'SALDADA',
        balance: 0,
        overdue: false,
      });
    });

    it('test_should_404_given_unknown_debt', async () => {
      prisma.professionalDebt.findUnique.mockResolvedValue(null);

      await expect(
        service.settleManually(ADMIN, 'debt-x', 'nota', NOW),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('test_should_409_given_already_settled_debt', async () => {
      prisma.professionalDebt.findUnique.mockResolvedValue({
        status: 'SALDADA',
        balance: D(0),
        professional_id: PRO,
      });

      await expect(
        service.settleManually(ADMIN, 'debt-1', 'nota', NOW),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('test_should_409_given_balance_changed_by_a_payment', async () => {
      prisma.professionalDebt.findUnique.mockResolvedValue({
        status: 'ABIERTA',
        balance: D(700),
        professional_id: PRO,
      });
      prisma.professionalDebt.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.settleManually(ADMIN, 'debt-1', 'nota', NOW),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.professionalDebtRecovery.create).not.toHaveBeenCalled();
    });
  });

  describe('listMine', () => {
    it('test_should_report_balance_and_delisting_given_overdue_debt', async () => {
      prisma.professionalDebt.findMany.mockResolvedValue([
        debtRow({ id: 'vencida', balance: D(400) }),
        debtRow({
          id: 'al-dia',
          balance: D(600),
          delist_at: new Date('2027-01-05T12:00:00Z'),
        }),
        debtRow({
          id: 'saldada',
          balance: D(0),
          status: 'SALDADA',
          settled_at: NOW,
        }),
      ]);

      const view = await service.listMine(PRO, NOW);

      expect(view.totalBalance).toBe(1000);
      expect(view.delisted).toBe(true);
      expect(view.nextDelistAt).toBe('2026-12-01T12:00:00.000Z');
      expect(view.recoveryCapPercent).toBe(50);
      expect(view.debts.map((d) => [d.id, d.overdue])).toEqual([
        ['vencida', true],
        ['al-dia', false],
        ['saldada', false],
      ]);
    });

    it('test_should_report_nothing_given_no_debts', async () => {
      const view = await service.listMine(PRO, NOW);

      expect(view).toMatchObject({
        totalBalance: 0,
        nextDelistAt: null,
        delisted: false,
        debts: [],
      });
    });

    it('test_should_403_given_non_professional', async () => {
      prisma.professional.findUnique.mockResolvedValue(null);

      await expect(service.listMine(PRO, NOW)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });
});
