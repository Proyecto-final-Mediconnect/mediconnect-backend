import {
  isSplitEnabled,
  splitPilotIds,
  splitStartsAt,
  withPaymentAccount,
} from './split-rules';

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

describe('splitPilotIds', () => {
  it('test_should_parse_comma_separated_ids_given_pilot_env', () => {
    expect([...splitPilotIds(' a , b,,c ')]).toEqual(['a', 'b', 'c']);
    expect(splitPilotIds(undefined).size).toBe(0);
    expect(splitPilotIds('').size).toBe(0);
  });
});

describe('splitStartsAt (ENG-255)', () => {
  it('test_should_return_null_given_missing_or_invalid_date', () => {
    expect(splitStartsAt(undefined)).toBeNull();
    expect(splitStartsAt('')).toBeNull();
    expect(splitStartsAt('cualquier cosa')).toBeNull();
  });

  it('test_should_use_argentina_midnight_given_date_without_time', () => {
    expect(splitStartsAt('2027-01-15')).toBe('2027-01-15T03:00:00.000Z');
  });

  it('test_should_normalize_given_same_instant_with_offset', () => {
    expect(splitStartsAt('2027-01-15T00:00:00-03:00')).toBe(
      splitStartsAt('2027-01-15'),
    );
  });
});
