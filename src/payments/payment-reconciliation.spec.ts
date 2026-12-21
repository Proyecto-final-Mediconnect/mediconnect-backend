import { Prisma } from '../../generated/prisma/client';
import {
  argentinaDay,
  comparePayment,
  planIssueChanges,
  previousArgentinaDay,
  type RecordedPayment,
  type ReportedPayment,
} from './payment-reconciliation';

/** ENG-254 — Reglas de la conciliación, sin base ni MercadoPago. */

function recorded(overrides: Partial<RecordedPayment> = {}): RecordedPayment {
  return {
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
    ...overrides,
  };
}

function reported(overrides: Partial<ReportedPayment> = {}): ReportedPayment {
  return {
    status: 'approved',
    transactionAmount: 15000,
    mercadopagoFee: 980.55,
    moneyReleaseDate: '2026-12-22T12:00:00.000-03:00',
    collectorId: '555',
    marketplaceFee: null,
    transactionAmountRefunded: 0,
    ...overrides,
  };
}

describe('comparePayment (ENG-254)', () => {
  it('sin diferencias no registra ni completa nada', () => {
    expect(comparePayment(recorded(), reported())).toEqual({
      discrepancies: [],
      fill: {},
    });
  });

  it('test_should_record_issue_given_amount_mismatch', () => {
    const { discrepancies, fill } = comparePayment(
      recorded(),
      reported({ transactionAmount: 14999.99 }),
    );
    expect(discrepancies).toEqual([
      { field: 'amount', expected: '15000.00', actual: '14999.99' },
    ]);
    expect(fill).toEqual({});
  });

  it.each([
    ['PENDIENTE', 'in_process'],
    ['APROBADO', 'approved'],
    ['RECHAZADO', 'cancelled'],
    ['REEMBOLSADO', 'refunded'],
  ] as const)('%s coincide con %s', (ours, theirs) => {
    const { discrepancies } = comparePayment(
      recorded({ status: ours }),
      reported({ status: theirs }),
    );
    expect(discrepancies).toEqual([]);
  });

  it('un contracargo que el webhook no registró es una diferencia de estado', () => {
    const { discrepancies } = comparePayment(
      recorded(),
      reported({ status: 'charged_back' }),
    );
    expect(discrepancies).toEqual([
      { field: 'status', expected: 'APROBADO', actual: 'charged_back' },
    ]);
  });

  it('test_should_not_record_reconciliation_issue_given_charged_back_payment', () => {
    const { discrepancies } = comparePayment(
      recorded({ status: 'CONTRACARGO' }),
      reported({ status: 'charged_back' }),
    );
    expect(discrepancies).toEqual([]);
  });

  it('test_should_fill_fee_given_missing_mercadopago_fee', () => {
    const { discrepancies, fill } = comparePayment(
      recorded({ mercadopago_fee: null, net_amount: null }),
      reported(),
    );
    expect(discrepancies).toEqual([]);
    expect(fill.mercadopago_fee?.toFixed(2)).toBe('980.55');
    // Neto = bruto − comisión − costo de MercadoPago.
    expect(fill.net_amount?.toFixed(2)).toBe('12519.45');
  });

  it('el neto descuenta también la deuda recuperada en el cobro', () => {
    const { fill } = comparePayment(
      recorded({
        mercadopago_fee: null,
        net_amount: null,
        debt_recovered_amount: new Prisma.Decimal('500.00'),
      }),
      reported(),
    );
    expect(fill.net_amount?.toFixed(2)).toBe('12019.45');
  });

  it('sin comisión (pago anterior a ENG-210) completa el costo pero no inventa un neto', () => {
    const { fill } = comparePayment(
      recorded({
        commission_amount: null,
        mercadopago_fee: null,
        net_amount: null,
      }),
      reported(),
    );
    expect(fill.mercadopago_fee?.toFixed(2)).toBe('980.55');
    expect(fill.net_amount).toBeUndefined();
  });

  it('un costo de MercadoPago distinto al registrado es una diferencia', () => {
    const { discrepancies, fill } = comparePayment(
      recorded(),
      reported({ mercadopagoFee: 1000 }),
    );
    expect(discrepancies).toEqual([
      { field: 'mercadopago_fee', expected: '980.55', actual: '1000.00' },
    ]);
    expect(fill).toEqual({});
  });

  it('completa la fecha de liberación que falta y registra la que cambió', () => {
    expect(
      comparePayment(recorded({ money_release_date: null }), reported()).fill,
    ).toEqual({ money_release_date: new Date('2026-12-22T15:00:00.000Z') });

    expect(
      comparePayment(
        recorded(),
        reported({ moneyReleaseDate: '2026-12-29T12:00:00.000-03:00' }),
      ).discrepancies,
    ).toEqual([
      {
        field: 'money_release_date',
        expected: '2026-12-22T15:00:00.000Z',
        actual: '2026-12-29T15:00:00.000Z',
      },
    ]);
  });

  describe('pagos reembolsados (ENG-290)', () => {
    // Al reembolsar, MercadoPago adelanta la liberación al día del reembolso.
    const otraFecha = { moneyReleaseDate: '2026-12-14T19:15:02.000-03:00' };

    it('test_should_ignore_release_date_given_refunded_payment', () => {
      const { discrepancies } = comparePayment(
        recorded({ status: 'REEMBOLSADO' }),
        reported({
          status: 'refunded',
          transactionAmountRefunded: 15000,
          ...otraFecha,
        }),
      );
      expect(discrepancies).toEqual([]);
    });

    it('test_should_ignore_release_date_given_partial_refund', () => {
      // Un reembolso parcial deja el pago aprobado en los dos lados.
      const { discrepancies } = comparePayment(
        recorded(),
        reported({ transactionAmountRefunded: 5000, ...otraFecha }),
      );
      expect(discrepancies).toEqual([]);
    });

    it('test_should_ignore_missing_release_date_given_refunded_payment', () => {
      const { discrepancies } = comparePayment(
        recorded({ status: 'REEMBOLSADO' }),
        reported({ status: 'refunded', moneyReleaseDate: null }),
      );
      expect(discrepancies).toEqual([]);
    });

    it('test_should_flag_release_date_given_approved_payment', () => {
      const { discrepancies } = comparePayment(recorded(), reported(otraFecha));
      expect(discrepancies.map((d) => d.field)).toEqual(['money_release_date']);
    });

    it('test_should_flag_amount_mismatch_given_refunded_payment', () => {
      const { discrepancies } = comparePayment(
        recorded({ status: 'REEMBOLSADO' }),
        reported({
          status: 'refunded',
          transactionAmount: 14000,
          transactionAmountRefunded: 14000,
          ...otraFecha,
        }),
      );
      expect(discrepancies).toEqual([
        { field: 'amount', expected: '15000.00', actual: '14000.00' },
      ]);
    });

    it('test_should_flag_status_given_refund_not_recorded', () => {
      // MercadoPago devolvió y nosotros no lo registramos: eso sí es alarma.
      const { discrepancies } = comparePayment(
        recorded(),
        reported({
          status: 'refunded',
          transactionAmountRefunded: 15000,
          ...otraFecha,
        }),
      );
      expect(discrepancies.map((d) => d.field)).toEqual(['status']);
    });

    it('test_should_close_open_release_date_issue_given_refunded_payment', () => {
      // Las dos alarmas falsas que hoy están abiertas se cierran solas en la
      // próxima corrida: el pago se vuelve a mirar por tener una abierta.
      const { discrepancies } = comparePayment(
        recorded({ status: 'REEMBOLSADO' }),
        reported({
          status: 'refunded',
          transactionAmountRefunded: 15000,
          ...otraFecha,
        }),
      );
      const changes = planIssueChanges(
        [{ id: 'i1', field: 'money_release_date', expected: 'a', actual: 'b' }],
        discrepancies,
      );
      expect(changes).toEqual({ create: [], update: [], resolve: ['i1'] });
    });
  });

  it('test_should_not_record_release_date_given_same_day_other_time', () => {
    // MercadoPago informa la liberación a otra hora del mismo día argentino.
    const { discrepancies, fill } = comparePayment(
      recorded({ money_release_date: new Date('2026-12-22T03:00:00.000Z') }),
      reported({ moneyReleaseDate: '2026-12-22T23:59:59.000-03:00' }),
    );
    expect(discrepancies).toEqual([]);
    expect(fill).toEqual({});
  });

  it('test_should_record_release_date_given_next_argentina_day', () => {
    // 23:59 del 21 contra 00:00 del 22, ambos en hora de Argentina.
    const { discrepancies } = comparePayment(
      recorded({ money_release_date: new Date('2026-12-22T02:59:00.000Z') }),
      reported({ moneyReleaseDate: '2026-12-22T00:00:00.000-03:00' }),
    );
    expect(discrepancies).toEqual([
      {
        field: 'money_release_date',
        expected: '2026-12-22T02:59:00.000Z',
        actual: '2026-12-22T03:00:00.000Z',
      },
    ]);
  });

  it('completa la cuenta que cobró y registra si es otra', () => {
    expect(
      comparePayment(recorded({ collector_id: null }), reported()).fill,
    ).toEqual({ collector_id: '555' });
    expect(
      comparePayment(recorded(), reported({ collectorId: '777' }))
        .discrepancies,
    ).toEqual([{ field: 'collector_id', expected: '555', actual: '777' }]);
  });

  describe('con split', () => {
    const split = (overrides: Partial<RecordedPayment> = {}) =>
      recorded({
        model: 'SPLIT',
        marketplace_fee: new Prisma.Decimal('2000.00'),
        ...overrides,
      });

    it('el marketplace_fee coincide con el de la preferencia', () => {
      const { discrepancies } = comparePayment(
        split(),
        reported({ marketplaceFee: 2000 }),
      );
      expect(discrepancies).toEqual([]);
    });

    it('test_should_not_record_marketplace_fee_given_recovery_below_planned', () => {
      // La preferencia retuvo comisión 1500 + deuda planificada 500, pero al
      // acreditar se recuperaron 200: el webhook guarda 200 y MercadoPago
      // igual informa los 2000 que se le pidieron.
      const { discrepancies } = comparePayment(
        split({ debt_recovered_amount: new Prisma.Decimal('200.00') }),
        reported({ marketplaceFee: 2000 }),
      );
      expect(discrepancies).toEqual([]);
    });

    it('un marketplace_fee distinto o ausente es una diferencia', () => {
      expect(
        comparePayment(split(), reported({ marketplaceFee: 1200 }))
          .discrepancies,
      ).toEqual([
        { field: 'marketplace_fee', expected: '2000.00', actual: '1200.00' },
      ]);
      expect(
        comparePayment(split(), reported({ marketplaceFee: null }))
          .discrepancies,
      ).toEqual([
        { field: 'marketplace_fee', expected: '2000.00', actual: null },
      ]);
    });

    it.each([
      ['PENDIENTE', 'pending'],
      ['PENDIENTE', 'in_process'],
      ['RECHAZADO', 'rejected'],
      ['REEMBOLSADO', 'refunded'],
    ] as const)(
      'test_should_not_record_marketplace_fee_given_split_%s_%s',
      (ours, theirs) => {
        // MercadoPago no informa `application_fee` si el pago no se aprobó.
        expect(
          comparePayment(
            split({ status: ours }),
            reported({ status: theirs, marketplaceFee: null }),
          ).discrepancies,
        ).toEqual([]);
      },
    );

    it('test_should_record_only_status_given_split_approved_here_pending_there', () => {
      expect(
        comparePayment(
          split(),
          reported({ status: 'pending', marketplaceFee: null }),
        ).discrepancies,
      ).toEqual([{ field: 'status', expected: 'APROBADO', actual: 'pending' }]);
    });

    it('test_should_skip_marketplace_fee_given_payment_before_column', () => {
      expect(
        comparePayment(
          split({ marketplace_fee: null }),
          reported({ marketplaceFee: 1234 }),
        ).discrepancies,
      ).toEqual([]);
    });

    it('en un centralizado no se mira el marketplace_fee', () => {
      expect(
        comparePayment(recorded(), reported({ marketplaceFee: 99 }))
          .discrepancies,
      ).toEqual([]);
    });
  });
});

describe('planIssueChanges (ENG-254)', () => {
  const AMOUNT = {
    field: 'amount' as const,
    expected: '15000.00',
    actual: '14000.00',
  };

  it('crea las diferencias nuevas', () => {
    expect(planIssueChanges([], [AMOUNT])).toEqual({
      create: [AMOUNT],
      update: [],
      resolve: [],
    });
  });

  it('test_should_not_duplicate_issue_given_second_run', () => {
    expect(planIssueChanges([{ id: 'i-1', ...AMOUNT }], [AMOUNT])).toEqual({
      create: [],
      update: [],
      resolve: [],
    });
  });

  it('actualiza una abierta cuyos valores cambiaron', () => {
    expect(
      planIssueChanges(
        [{ id: 'i-1', ...AMOUNT }],
        [{ ...AMOUNT, actual: '13000.00' }],
      ),
    ).toEqual({
      create: [],
      update: [{ id: 'i-1', expected: '15000.00', actual: '13000.00' }],
      resolve: [],
    });
  });

  it('cierra las que ya no aparecen', () => {
    expect(planIssueChanges([{ id: 'i-1', ...AMOUNT }], [])).toEqual({
      create: [],
      update: [],
      resolve: ['i-1'],
    });
  });
});

describe('previousArgentinaDay (ENG-254)', () => {
  it('a las 6:15 de Argentina toma el día anterior entero', () => {
    expect(previousArgentinaDay(new Date('2026-12-09T09:15:00.000Z'))).toEqual({
      from: new Date('2026-12-08T03:00:00.000Z'),
      to: new Date('2026-12-09T03:00:00.000Z'),
    });
  });

  it('a las 23:30 de Argentina (02:30 UTC del día siguiente) sigue siendo el mismo día', () => {
    expect(previousArgentinaDay(new Date('2026-12-10T02:30:00.000Z'))).toEqual({
      from: new Date('2026-12-08T03:00:00.000Z'),
      to: new Date('2026-12-09T03:00:00.000Z'),
    });
  });
});

describe('argentinaDay (ENG-254)', () => {
  it('usa el día de Argentina, no el de UTC', () => {
    expect(argentinaDay(new Date('2026-12-22T02:59:59.999Z'))).toBe(
      '2026-12-21',
    );
    expect(argentinaDay(new Date('2026-12-22T03:00:00.000Z'))).toBe(
      '2026-12-22',
    );
  });
});
