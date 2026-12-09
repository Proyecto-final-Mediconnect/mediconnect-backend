import { Prisma } from '../../generated/prisma/client';
import {
  commissionAmount,
  commissionPercentFor,
  paymentBreakdown,
} from './commission';

const RATES = {
  firstPercent: new Prisma.Decimal(10),
  followUpPercent: new Prisma.Decimal(5),
};

describe('commission (ENG-210, ADR-019 §2)', () => {
  it('test_should_use_first_rate_given_first_consultation', () => {
    expect(commissionPercentFor(RATES, true).toString()).toBe('10');
    expect(commissionPercentFor(RATES, false).toString()).toBe('5');
  });

  it('test_should_compute_exact_commission_given_round_price', () => {
    expect(commissionAmount('18000.00', 10).toString()).toBe('1800');
    expect(commissionAmount('18000.00', 5).toString()).toBe('900');
  });

  it('test_should_round_half_up_to_cents_given_fractional_commission', () => {
    // 12345,67 × 5 % = 617,2835 → 617,28
    expect(commissionAmount('12345.67', 5).toString()).toBe('617.28');
    // 0,25 × 10 % = 0,025 → 0,03 (mitad hacia arriba)
    expect(commissionAmount('0.25', 10).toString()).toBe('0.03');
    // 333,33 × 7,5 % = 24,99975 → 25,00
    expect(commissionAmount('333.33', '7.5').toString()).toBe('25');
  });

  it('test_should_compute_net_given_mp_fee', () => {
    const b = paymentBreakdown({
      gross: '18000.00',
      commissionPercent: 10,
      mercadopagoFee: 1176.12,
    });

    expect(b.commission.toString()).toBe('1800');
    // 18000 − 1800 − 1176,12: cierra al centavo.
    expect(b.net!.toString()).toBe('15023.88');
    expect(b.gross.minus(b.commission).minus(b.mercadopagoFee!)).toEqual(b.net);
  });

  it('test_should_leave_net_null_given_mp_fee_unknown', () => {
    const b = paymentBreakdown({ gross: '18000.00', commissionPercent: 5 });

    expect(b.mercadopagoFee).toBeNull();
    expect(b.net).toBeNull();
  });

  it('test_should_compute_net_given_zero_mp_fee', () => {
    const b = paymentBreakdown({
      gross: '10000.00',
      commissionPercent: 5,
      mercadopagoFee: 0,
    });

    expect(b.net!.toString()).toBe('9500');
  });
});
