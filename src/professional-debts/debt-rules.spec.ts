import { Prisma } from '../../generated/prisma/client';
import {
  allocateRecovery,
  debtForRefund,
  recoveryCap,
  withoutOverdueDebt,
} from './debt-rules';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

describe('debt-rules (ENG-210, ADR-019 §5)', () => {
  it('test_should_exclude_platform_commission_given_refund_with_commission', () => {
    // Reembolso de 18000 con 10 %: la plataforma devuelve 1800 de su cuenta.
    expect(debtForRefund('18000.00', 10)).toEqual(D('16200'));
    // 9000 (50 %) con 5 %: 9000 − 450.
    expect(debtForRefund('9000.00', 5)).toEqual(D('8550'));
  });

  it('test_should_owe_full_refund_given_payment_without_commission', () => {
    expect(debtForRefund('15000.00', null)).toEqual(D('15000'));
  });

  it('test_should_round_cap_down_given_fractional_cap', () => {
    expect(recoveryCap('18000.00', 50)).toEqual(D('9000'));
    // 333,33 × 50 % = 166,665 → 166,66: nunca más que el tope.
    expect(recoveryCap('333.33', 50)).toEqual(D('166.66'));
  });

  it('test_should_allocate_oldest_first_given_several_debts', () => {
    const parts = allocateRecovery(
      [
        { id: 'vieja', balance: D('1000') },
        { id: 'nueva', balance: D('5000') },
      ],
      D('2500'),
    );

    expect(parts).toEqual([
      { id: 'vieja', amount: D('1000') },
      { id: 'nueva', amount: D('1500') },
    ]);
  });

  it('test_should_allocate_only_balance_given_max_above_total_debt', () => {
    const parts = allocateRecovery([{ id: 'a', balance: D('300') }], D('9000'));

    expect(parts).toEqual([{ id: 'a', amount: D('300') }]);
  });

  it('test_should_allocate_nothing_given_zero_max', () => {
    expect(allocateRecovery([{ id: 'a', balance: D('300') }], 0)).toEqual([]);
  });

  it('test_should_filter_open_debts_past_delist_date_given_now', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    expect(withoutOverdueDebt(now)).toEqual({
      debts: { none: { status: 'ABIERTA', delist_at: { lte: now } } },
    });
  });
});
