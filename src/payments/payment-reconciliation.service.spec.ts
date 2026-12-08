import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';

jest.mock('@sentry/nestjs', () => ({
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MercadoPagoAccountService } from './mercadopago-account.service';
import {
  MercadoPagoApiError,
  type MercadoPagoPayment,
  MercadoPagoService,
} from './mercadopago.service';
import { PaymentReconciliationService } from './payment-reconciliation.service';

/**
 * ENG-254 — Conciliación diaria con MercadoPago.
 *
 * La base es un doble en memoria (pagos y diferencias) para poder correr el job
 * dos veces y ver qué quedó escrito. MercadoPago va mockeado.
 */

const NOW = new Date('2026-12-09T09:15:00.000Z');

interface PaymentRow {
  id: string;
  mercadopago_payment_id: string | null;
  status: 'PENDIENTE' | 'APROBADO' | 'RECHAZADO' | 'REEMBOLSADO';
  model: 'CENTRALIZADO' | 'SPLIT';
  amount: Prisma.Decimal;
  collector_id: string | null;
  commission_amount: Prisma.Decimal | null;
  mercadopago_fee: Prisma.Decimal | null;
  net_amount: Prisma.Decimal | null;
  money_release_date: Date | null;
  debt_recovered_amount: Prisma.Decimal | null;
  appointment: { professional_id: string };
}

interface IssueRow {
  id: string;
  payment_id: string;
  field: string;
  expected: string | null;
  actual: string | null;
  detected_at: Date;
  resolved_at: Date | null;
}

function paymentRow(overrides: Partial<PaymentRow> = {}): PaymentRow {
  return {
    id: 'pay-1',
    mercadopago_payment_id: 'mp-1',
    status: 'APROBADO',
    model: 'CENTRALIZADO',
    amount: new Prisma.Decimal('15000.00'),
    collector_id: '555',
    commission_amount: new Prisma.Decimal('1500.00'),
    mercadopago_fee: new Prisma.Decimal('980.55'),
    net_amount: new Prisma.Decimal('12519.45'),
    money_release_date: new Date('2026-12-22T15:00:00.000Z'),
    debt_recovered_amount: null,
    appointment: { professional_id: 'prof-1' },
    ...overrides,
  };
}

function reported(
  overrides: Partial<MercadoPagoPayment> = {},
): MercadoPagoPayment {
  return {
    id: 'mp-1',
    status: 'approved',
    statusDetail: 'accredited',
    transactionAmount: 15000,
    currencyId: 'ARS',
    externalReference: 'apt-1',
    paymentMethodId: 'visa',
    approvedAt: '2026-12-08T14:00:00.000-03:00',
    mercadopagoFee: 980.55,
    moneyReleaseDate: '2026-12-22T12:00:00.000-03:00',
    collectorId: '555',
    marketplaceFee: null,
    ...overrides,
  };
}

/** Base en memoria con lo que usa el service. */
function fakeDb(payments: PaymentRow[]) {
  const issues: IssueRow[] = [];
  let nextId = 1;
  const openOf = (paymentId: string) =>
    issues.filter((i) => i.payment_id === paymentId && !i.resolved_at);

  const prisma = {
    payment: {
      findMany: jest.fn(() =>
        Promise.resolve(
          payments.map((p) => ({
            ...p,
            reconciliation_issues: openOf(p.id).map((i) => ({
              id: i.id,
              field: i.field,
              expected: i.expected,
              actual: i.actual,
            })),
          })),
        ),
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<PaymentRow>;
        }) => {
          const row = payments.find((p) => p.id === where.id);
          if (row) Object.assign(row, data);
          return Promise.resolve({ count: row ? 1 : 0 });
        },
      ),
    },
    paymentReconciliationIssue: {
      createMany: jest.fn(
        ({
          data,
        }: {
          data: Omit<IssueRow, 'id' | 'resolved_at'>[];
          skipDuplicates: boolean;
        }) => {
          let count = 0;
          for (const d of data) {
            // Lo que hace el índice único parcial de la migración.
            if (openOf(d.payment_id).some((i) => i.field === d.field)) continue;
            issues.push({ ...d, id: `issue-${nextId++}`, resolved_at: null });
            count += 1;
          }
          return Promise.resolve({ count });
        },
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string | { in: string[] }; resolved_at: null };
          data: Partial<IssueRow>;
        }) => {
          const ids = typeof where.id === 'string' ? [where.id] : where.id.in;
          const rows = issues.filter(
            (i) => ids.includes(i.id) && !i.resolved_at,
          );
          rows.forEach((r) => Object.assign(r, data));
          return Promise.resolve({ count: rows.length });
        },
      ),
    },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma, issues, payments };
}

describe('PaymentReconciliationService', () => {
  let getPayment: jest.Mock;
  let getAccessToken: jest.Mock;
  let isConfigured: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    getPayment = jest.fn();
    getAccessToken = jest.fn();
    isConfigured = jest.fn().mockReturnValue(true);
  });

  function serviceFor(db: ReturnType<typeof fakeDb>) {
    return new PaymentReconciliationService(
      db.prisma as unknown as PrismaService,
      { getPayment, isConfigured } as unknown as MercadoPagoService,
      { getAccessToken } as unknown as MercadoPagoAccountService,
    );
  }

  it('test_should_record_issue_given_amount_mismatch', async () => {
    const db = fakeDb([paymentRow()]);
    getPayment.mockResolvedValue(reported({ transactionAmount: 14000 }));

    const summary = await serviceFor(db).reconcile(NOW);

    expect(db.issues).toEqual([
      expect.objectContaining({
        payment_id: 'pay-1',
        field: 'amount',
        expected: '15000.00',
        actual: '14000.00',
        detected_at: NOW,
        resolved_at: null,
      }),
    ]);
    // El monto cobrado no se toca: la diferencia la resuelve una persona.
    expect(db.payments[0].amount.toFixed(2)).toBe('15000.00');
    expect(db.prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ checked: 1, issues: 1, failed: 0 });
  });

  it('test_should_fill_fee_given_missing_mercadopago_fee', async () => {
    const db = fakeDb([
      paymentRow({
        mercadopago_fee: null,
        net_amount: null,
        money_release_date: null,
      }),
    ]);
    getPayment.mockResolvedValue(reported());

    const summary = await serviceFor(db).reconcile(NOW);

    const [row] = db.payments;
    expect(row.mercadopago_fee?.toFixed(2)).toBe('980.55');
    expect(row.net_amount?.toFixed(2)).toBe('12519.45');
    expect(row.money_release_date).toEqual(
      new Date('2026-12-22T15:00:00.000Z'),
    );
    expect(row.amount.toFixed(2)).toBe('15000.00');
    // Completar el desglose no es una diferencia.
    expect(db.issues).toEqual([]);
    expect(summary).toMatchObject({ checked: 1, filled: 1, issues: 0 });
    // Y no pisa lo que el webhook pudo haber escrito mientras tanto.
    expect(db.prisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'pay-1',
          mercadopago_fee: null,
          money_release_date: null,
        }) as unknown,
      }),
    );
  });

  it('test_should_not_duplicate_issue_given_second_run', async () => {
    const db = fakeDb([paymentRow()]);
    getPayment.mockResolvedValue(
      reported({ transactionAmount: 14000, status: 'refunded' }),
    );
    const service = serviceFor(db);

    const first = await service.reconcile(NOW);
    const second = await service.reconcile(
      new Date(NOW.getTime() + 86_400_000),
    );

    expect(first.issues).toBe(2);
    expect(second.issues).toBe(0);
    expect(db.issues.map((i) => i.field).sort()).toEqual(['amount', 'status']);
    expect(db.issues.every((i) => i.resolved_at === null)).toBe(true);
    // La segunda corrida no intenta crear nada.
    expect(
      db.prisma.paymentReconciliationIssue.createMany,
    ).toHaveBeenCalledTimes(1);
  });

  it('test_should_continue_given_mercadopago_error_on_one_payment', async () => {
    const db = fakeDb([
      paymentRow({ id: 'pay-1', mercadopago_payment_id: 'mp-1' }),
      paymentRow({ id: 'pay-2', mercadopago_payment_id: 'mp-2' }),
    ]);
    const error = new MercadoPagoApiError(500, 502, 'falló');
    getPayment.mockImplementation((id: string) =>
      id === 'mp-1'
        ? Promise.reject(error)
        : Promise.resolve(reported({ id, transactionAmount: 14000 })),
    );

    const summary = await serviceFor(db).reconcile(NOW);

    expect(summary).toMatchObject({ checked: 1, issues: 1, failed: 1 });
    expect(db.issues).toEqual([
      expect.objectContaining({ payment_id: 'pay-2', field: 'amount' }),
    ]);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      error,
      expect.objectContaining({
        extra: { paymentId: 'pay-1', mpPaymentId: 'mp-1' },
      }),
    );
  });

  it('cierra la diferencia cuando MercadoPago y nosotros vuelven a coincidir', async () => {
    const db = fakeDb([paymentRow()]);
    getPayment.mockResolvedValueOnce(reported({ status: 'charged_back' }));
    const service = serviceFor(db);
    await service.reconcile(NOW);

    getPayment.mockResolvedValueOnce(reported());
    const later = new Date(NOW.getTime() + 86_400_000);
    const summary = await service.reconcile(later);

    expect(summary).toMatchObject({ resolved: 1, issues: 0 });
    expect(db.issues).toEqual([
      expect.objectContaining({ field: 'status', resolved_at: later }),
    ]);
  });

  it('actualiza lo informado de una diferencia abierta que cambió', async () => {
    const db = fakeDb([paymentRow()]);
    getPayment.mockResolvedValueOnce(reported({ transactionAmount: 14000 }));
    const service = serviceFor(db);
    await service.reconcile(NOW);

    getPayment.mockResolvedValueOnce(reported({ transactionAmount: 13000 }));
    await service.reconcile(new Date(NOW.getTime() + 86_400_000));

    expect(db.issues).toEqual([
      expect.objectContaining({
        field: 'amount',
        actual: '13000.00',
        detected_at: NOW,
        resolved_at: null,
      }),
    ]);
  });

  it('consulta un pago con split con el token del profesional', async () => {
    const db = fakeDb([
      paymentRow({ model: 'SPLIT', debt_recovered_amount: null }),
    ]);
    getAccessToken.mockResolvedValue('APP_USR-profesional');
    getPayment.mockResolvedValue(reported({ marketplaceFee: 1500 }));

    const summary = await serviceFor(db).reconcile(NOW);

    expect(getAccessToken).toHaveBeenCalledWith('prof-1', NOW);
    expect(getPayment).toHaveBeenCalledWith('mp-1', 'APP_USR-profesional');
    expect(summary).toMatchObject({ checked: 1, issues: 0 });
  });

  it('un centralizado se consulta con el token de la plataforma', async () => {
    const db = fakeDb([paymentRow()]);
    getPayment.mockResolvedValue(reported());

    await serviceFor(db).reconcile(NOW);

    expect(getAccessToken).not.toHaveBeenCalled();
    expect(getPayment).toHaveBeenCalledWith('mp-1');
  });

  it('un profesional sin cuenta usable no corta la corrida', async () => {
    const db = fakeDb([
      paymentRow({ id: 'pay-1', model: 'SPLIT' }),
      paymentRow({ id: 'pay-2', mercadopago_payment_id: 'mp-2' }),
    ]);
    getAccessToken.mockResolvedValue(null);
    getPayment.mockResolvedValue(reported({ id: 'mp-2' }));

    const summary = await serviceFor(db).reconcile(NOW);

    expect(summary).toMatchObject({ checked: 1, skipped: 1, failed: 0 });
    expect(getPayment).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('pay-1'),
      expect.objectContaining({ level: 'warning' }),
    );
  });

  it('sin MercadoPago configurado no consulta nada', async () => {
    const db = fakeDb([paymentRow()]);
    isConfigured.mockReturnValue(false);

    const summary = await serviceFor(db).reconcile(NOW);

    expect(db.prisma.payment.findMany).not.toHaveBeenCalled();
    expect(summary).toEqual({
      checked: 0,
      issues: 0,
      filled: 0,
      resolved: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('busca los pagos del día anterior en hora de Argentina', async () => {
    const db = fakeDb([]);

    await serviceFor(db).reconcile(NOW);

    const [[args]] = db.prisma.payment.findMany.mock.calls as unknown as [
      [{ where: { OR: { confirmed_at?: unknown }[] }; take: number }],
    ];
    expect(args.where.OR[0]).toEqual({
      confirmed_at: {
        gte: new Date('2026-12-08T03:00:00.000Z'),
        lt: new Date('2026-12-09T03:00:00.000Z'),
      },
    });
    expect(args.take).toBe(200);
  });
});
