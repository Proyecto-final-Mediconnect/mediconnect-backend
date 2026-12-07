import { isSplitEnabled, withPaymentAccount } from './split-rules';

describe('split-rules (ENG-210)', () => {
  it('test_should_enable_split_only_given_flag_true', () => {
    expect(isSplitEnabled({ PAYMENTS_SPLIT_ENABLED: 'true' })).toBe(true);
    expect(isSplitEnabled({ PAYMENTS_SPLIT_ENABLED: 'false' })).toBe(false);
    expect(isSplitEnabled({})).toBe(false);
  });

  it('test_should_require_usable_payment_account_given_split_enabled', () => {
    expect(withPaymentAccount(true)).toEqual({
      payment_account: { is: { status: { in: ['VINCULADA', 'ERROR'] } } },
    });
  });

  it('test_should_not_filter_given_split_disabled', () => {
    expect(withPaymentAccount(false)).toEqual({});
  });
});
