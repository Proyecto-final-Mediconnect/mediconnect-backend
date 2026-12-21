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
import {
  PaymentReconciliationService,
  ReconciliationAbortedError,
} from './payment-reconciliation.service';

/**
 * ENG-254 — Conciliación diaria con MercadoPago.
 *
 * La base es un doble en memoria (pagos y diferencias) para poder correr el job
 * dos veces y ver qué quedó escrito. El `findMany` evalúa el `where`, el orden
 * por `id`, el cursor y el `take` que arma el service, así que los tests de
 * ventana y de paginación ejercitan la consulta de verdad (salvo la semántica
 * de SQL, que no se imita). MercadoPago va mockeado.
 *
 * Límite: el índice único parcial que hace de red de seguridad contra dos
 * corridas cruzadas no se puede probar acá; lo cubre
 * `test/payment-reconciliation.integration.spec.ts` contra Postgres.
 */

const NOW = new Date('2026-12-09T09:15:00.000Z');
/** 12:00 de Argentina del día anterior a {@link NOW}. */
const YESTERDAY = new Date('2026-12-08T15:00:00.000Z');
const DAY = 86_400_000;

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
  marketplace_fee: Prisma.Decimal | null;
  created_at: Date;
  confirmed_at: Date | null;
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
    marketplace_fee: null,
    created_at: YESTERDAY,
    confirmed_at: YESTERDAY,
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
    transactionAmountRefunded: 0,
    ...overrides,
  };
}

type Where = Record<string, unknown>;

/**
 * Lo justo de un `where` de Prisma para lo que arma el service: `AND`, `OR`,
 * igualdad, `null`, `{ not: null }`, `gte`/`gt`/`lt` y `some` de las
 * diferencias abiertas.
 */
function matches(
  row: PaymentRow,
  where: Where,
  hasOpenIssue: (id: string) => boolean,
): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') {
      return (cond as Where[]).every((w) => matches(row, w, hasOpenIssue));
    }
    if (key === 'OR') {
      return (cond as Where[]).some((w) => matches(row, w, hasOpenIssue));
    }
    if (key === 'reconciliation_issues') return hasOpenIssue(row.id);
    const value = (row as unknown as Record<string, unknown>)[key];
    if (cond === null || typeof cond !== 'object') return value === cond;
    const ops = cond as Record<string, unknown>;
    return Object.entries(ops).every(([op, ref]) => {
      if (op === 'not') return value !== ref;
      if (value == null) return false;
      const a = value instanceof Date ? value.getTime() : (value as string);
      const b = ref instanceof Date ? ref.getTime() : (ref as string);
      if (op === 'gte') return a >= b;
      if (op === 'gt') return a > b;
      if (op === 'lt') return a < b;
      throw new Error(`operador no soportado en el doble: ${op}`);
    });
  });
}

/** Base en memoria con lo que usa el service. */
function fakeDb(payments: PaymentRow[]) {
  const issues: IssueRow[] = [];
  let nextId = 1;
  const openOf = (paymentId: string) =>
    issues.filter((i) => i.payment_id === paymentId && !i.resolved_at);
  const hasOpenIssue = (paymentId: string) => openOf(paymentId).length > 0;
  const $transaction = jest.fn<unknown, [(tx: unknown) => unknown]>();

  const prisma = {
    payment: {
      findMany: jest.fn(({ where, take }: { where: Where; take: number }) =>
        Promise.resolve(
          payments
            .filter((p) => matches(p, where, hasOpenIssue))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .slice(0, take)
            .map((p) => ({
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
    $transaction,
  };
  $transaction.mockImplementation((cb) => cb(prisma));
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
      paymentRow({
        model: 'SPLIT',
        marketplace_fee: new Prisma.Decimal('1500.00'),
      }),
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

  describe('qué pagos entran', () => {
    /** Qué pagos consultó la corrida, en orden. */
    const consulted = () =>
      (getPayment.mock.calls as [string][]).map(([id]) => id);

    beforeEach(() => {
      getPayment.mockImplementation((id: string) =>
        Promise.resolve(reported({ id })),
      );
    });

    it('test_should_include_payment_given_created_at_start_of_previous_argentina_day', async () => {
      const db = fakeDb([
        paymentRow({
          id: 'pay-borde',
          mercadopago_payment_id: 'mp-borde',
          status: 'RECHAZADO',
          created_at: new Date('2026-12-08T03:00:00.000Z'), // 00:00 del 8
          confirmed_at: null,
        }),
        paymentRow({
          id: 'pay-antes',
          mercadopago_payment_id: 'mp-antes',
          status: 'RECHAZADO',
          created_at: new Date('2026-12-08T02:59:59.999Z'), // 23:59 del 7
          confirmed_at: null,
        }),
      ]);
      getPayment.mockResolvedValue(reported({ status: 'rejected' }));

      await serviceFor(db).reconcile(NOW);

      expect(consulted()).toEqual(['mp-borde']);
    });

    it('test_should_exclude_payment_given_confirmed_at_start_of_today', async () => {
      const db = fakeDb([
        paymentRow({
          id: 'pay-hoy',
          mercadopago_payment_id: 'mp-hoy',
          created_at: new Date('2026-12-09T03:00:00.000Z'), // 00:00 del 9
          confirmed_at: new Date('2026-12-09T03:00:00.000Z'),
        }),
        paymentRow({
          id: 'pay-ayer',
          mercadopago_payment_id: 'mp-ayer',
          created_at: new Date('2026-12-07T15:00:00.000Z'),
          confirmed_at: new Date('2026-12-09T02:59:59.999Z'), // 23:59 del 8
        }),
      ]);

      await serviceFor(db).reconcile(NOW);

      expect(consulted()).toEqual(['mp-ayer']);
    });

    it('test_should_reconcile_all_previous_day_payments_given_more_than_one_page_and_open_issues', async () => {
      // 250 pagos de ayer (más que una página) y 250 viejos con una diferencia
      // abierta. Antes, los viejos ocupaban el tope de 200 y los de ayer
      // quedaban afuera para siempre.
      const old = Array.from({ length: 250 }, (_, i) =>
        paymentRow({
          id: `a-old-${String(i).padStart(3, '0')}`,
          mercadopago_payment_id: `mp-old-${i}`,
          created_at: new Date(NOW.getTime() - 20 * DAY),
          confirmed_at: new Date(NOW.getTime() - 20 * DAY),
        }),
      );
      const yesterday = Array.from({ length: 250 }, (_, i) =>
        paymentRow({
          id: `b-ayer-${String(i).padStart(3, '0')}`,
          mercadopago_payment_id: `mp-ayer-${i}`,
        }),
      );
      const db = fakeDb([...old, ...yesterday]);
      for (const p of old) {
        db.issues.push({
          id: `issue-${p.id}`,
          payment_id: p.id,
          field: 'amount',
          expected: '15000.00',
          actual: '14000.00',
          detected_at: new Date(NOW.getTime() - 19 * DAY),
          resolved_at: null,
        });
      }
      getPayment.mockImplementation((id: string) =>
        Promise.resolve(
          reported({
            id,
            transactionAmount: id.startsWith('mp-old') ? 14000 : 15000,
          }),
        ),
      );

      const summary = await serviceFor(db).reconcile(NOW);

      const ids = consulted();
      expect(ids).toHaveLength(500);
      // Primero todos los de ayer, después el resto.
      expect(ids.slice(0, 250).every((id) => id.startsWith('mp-ayer'))).toBe(
        true,
      );
      expect(summary).toMatchObject({ checked: 500, issues: 0, failed: 0 });
      // Se leyó de a 100 con cursor por id, no con un tope.
      const calls = db.prisma.payment.findMany.mock.calls as unknown as [
        { take: number; orderBy: unknown },
      ][];
      expect(calls.every(([args]) => args.take === 100)).toBe(true);
      expect(calls[0][0].orderBy).toEqual({ id: 'asc' });
    });

    it('test_should_consult_once_given_payment_in_both_groups', async () => {
      // Pendiente de ayer: entra en la tanda del día anterior y en la de
      // pendientes recientes.
      const db = fakeDb([
        paymentRow({ status: 'PENDIENTE', confirmed_at: null }),
      ]);
      getPayment.mockResolvedValue(reported({ status: 'pending' }));

      await serviceFor(db).reconcile(NOW);

      expect(getPayment).toHaveBeenCalledTimes(1);
    });

    it('test_should_record_status_issue_given_old_pending_with_lost_approved_webhook', async () => {
      const db = fakeDb([
        paymentRow({
          status: 'PENDIENTE',
          created_at: new Date(NOW.getTime() - 5 * DAY),
          confirmed_at: null,
          mercadopago_fee: null,
          net_amount: null,
          money_release_date: null,
        }),
      ]);
      getPayment.mockResolvedValue(reported({ status: 'approved' }));

      await serviceFor(db).reconcile(NOW);

      expect(db.issues).toEqual([
        expect.objectContaining({
          field: 'status',
          expected: 'PENDIENTE',
          actual: 'approved',
        }),
      ]);
    });

    it('test_should_skip_pending_given_older_than_lookback', async () => {
      const db = fakeDb([
        paymentRow({
          id: 'pay-6d',
          mercadopago_payment_id: 'mp-6d',
          status: 'PENDIENTE',
          created_at: new Date(NOW.getTime() - 7 * DAY + 1),
          confirmed_at: null,
        }),
        paymentRow({
          id: 'pay-8d',
          mercadopago_payment_id: 'mp-8d',
          status: 'PENDIENTE',
          created_at: new Date(NOW.getTime() - 8 * DAY),
          confirmed_at: null,
        }),
        paymentRow({
          id: 'pay-sin-mp',
          mercadopago_payment_id: null,
          status: 'PENDIENTE',
          created_at: new Date(NOW.getTime() - 2 * DAY),
          confirmed_at: null,
        }),
      ]);
      getPayment.mockResolvedValue(reported({ status: 'pending' }));

      await serviceFor(db).reconcile(NOW);

      expect(consulted()).toEqual(['mp-6d']);
    });

    it('test_should_include_incomplete_approved_given_within_30_days_only', async () => {
      const incomplete = { mercadopago_fee: null, net_amount: null };
      const db = fakeDb([
        paymentRow({
          id: 'pay-29d',
          mercadopago_payment_id: 'mp-29d',
          created_at: new Date(NOW.getTime() - 29 * DAY),
          confirmed_at: new Date(NOW.getTime() - 29 * DAY),
          ...incomplete,
        }),
        paymentRow({
          id: 'pay-31d',
          mercadopago_payment_id: 'mp-31d',
          created_at: new Date(NOW.getTime() - 31 * DAY),
          confirmed_at: new Date(NOW.getTime() - 31 * DAY),
          ...incomplete,
        }),
        paymentRow({
          id: 'pay-completo',
          mercadopago_payment_id: 'mp-completo',
          created_at: new Date(NOW.getTime() - 5 * DAY),
          confirmed_at: new Date(NOW.getTime() - 5 * DAY),
        }),
      ]);

      await serviceFor(db).reconcile(NOW);

      expect(consulted()).toEqual(['mp-29d']);
    });
  });

  describe('split', () => {
    it('test_should_not_record_marketplace_fee_given_split_rejected', async () => {
      const db = fakeDb([
        paymentRow({
          model: 'SPLIT',
          status: 'RECHAZADO',
          marketplace_fee: new Prisma.Decimal('1500.00'),
          mercadopago_fee: null,
          net_amount: null,
          money_release_date: null,
        }),
      ]);
      getAccessToken.mockResolvedValue('APP_USR-profesional');
      getPayment.mockResolvedValue(
        reported({
          status: 'rejected',
          marketplaceFee: null,
          mercadopagoFee: null,
          moneyReleaseDate: null,
        }),
      );

      const summary = await serviceFor(db).reconcile(NOW);

      expect(db.issues).toEqual([]);
      expect(summary).toMatchObject({ checked: 1, issues: 0 });
    });

    it('test_should_not_record_marketplace_fee_given_recovery_below_planned', async () => {
      // Preferencia: 1500 de comisión + 500 de deuda planificada. El webhook
      // recuperó 200 y lo guardó; MercadoPago retuvo los 2000 pedidos.
      const db = fakeDb([
        paymentRow({
          model: 'SPLIT',
          marketplace_fee: new Prisma.Decimal('2000.00'),
          debt_recovered_amount: new Prisma.Decimal('200.00'),
        }),
      ]);
      getAccessToken.mockResolvedValue('APP_USR-profesional');
      getPayment.mockResolvedValue(reported({ marketplaceFee: 2000 }));

      const summary = await serviceFor(db).reconcile(NOW);

      expect(db.issues).toEqual([]);
      expect(summary).toMatchObject({ checked: 1, issues: 0 });
    });
  });

  it('test_should_not_open_transaction_given_nothing_to_write', async () => {
    const db = fakeDb([paymentRow()]);
    getPayment.mockResolvedValue(reported());

    const summary = await serviceFor(db).reconcile(NOW);

    expect(summary).toMatchObject({ checked: 1, issues: 0, filled: 0 });
    expect(db.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('test_should_abort_with_error_given_consecutive_mercadopago_failures', async () => {
    const db = fakeDb(
      Array.from({ length: 20 }, (_, i) =>
        paymentRow({
          id: `pay-${String(i).padStart(2, '0')}`,
          mercadopago_payment_id: `mp-${i}`,
        }),
      ),
    );
    getPayment.mockRejectedValue(new MercadoPagoApiError(500, 429, 'limitado'));

    await expect(serviceFor(db).reconcile(NOW)).rejects.toBeInstanceOf(
      ReconciliationAbortedError,
    );

    // Corta al quinto fallo seguido: ni 20 requests ni 20 eventos a Sentry.
    expect(getPayment).toHaveBeenCalledTimes(5);
    expect(Sentry.captureException).toHaveBeenCalledTimes(5);
  });

  it('test_should_not_abort_given_failures_interleaved_with_successes', async () => {
    const db = fakeDb(
      Array.from({ length: 12 }, (_, i) =>
        paymentRow({
          id: `pay-${String(i).padStart(2, '0')}`,
          mercadopago_payment_id: `mp-${i}`,
        }),
      ),
    );
    // Falla 4 de cada 6: nunca 5 seguidos.
    let call = 0;
    getPayment.mockImplementation((id: string) =>
      call++ % 6 < 4
        ? Promise.reject(new MercadoPagoApiError(500, 502, 'falló'))
        : Promise.resolve(reported({ id })),
    );

    const summary = await serviceFor(db).reconcile(NOW);

    expect(summary).toMatchObject({ checked: 4, failed: 8 });
  });
});
