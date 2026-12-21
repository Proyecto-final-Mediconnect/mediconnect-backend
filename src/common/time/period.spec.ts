import { BadRequestException } from '@nestjs/common';
import { currentMonth, lastDays, optionalRange, resolvePeriod } from './period';

describe('período de reporte (ENG-194, ENG-198)', () => {
  const NOW = new Date('2026-11-20T15:00:00.000Z');

  it('las fechas son días de Argentina, inclusivos', () => {
    expect(
      resolvePeriod('2026-11-01', '2026-11-30', currentMonth(NOW)),
    ).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
      start: new Date('2026-11-01T03:00:00.000Z'),
      end: new Date('2026-12-01T03:00:00.000Z'),
    });
  });

  it('lo que falta sale del período por defecto', () => {
    expect(currentMonth(NOW)).toEqual({ from: '2026-11-01', to: '2026-11-20' });
    expect(lastDays(30, NOW)).toEqual({ from: '2026-10-22', to: '2026-11-20' });
    expect(resolvePeriod(undefined, '2026-11-10', currentMonth(NOW)).from).toBe(
      '2026-11-01',
    );
  });

  it('rechaza un período al revés o de más de un año', () => {
    expect(() =>
      resolvePeriod('2026-11-30', '2026-11-01', currentMonth(NOW)),
    ).toThrow(BadRequestException);
    expect(() =>
      resolvePeriod('2025-01-01', '2026-11-01', currentMonth(NOW)),
    ).toThrow(BadRequestException);
  });
});

describe('optionalRange (ENG-294)', () => {
  it('test_should_cover_whole_argentine_days_given_from_and_to', () => {
    expect(optionalRange('2026-12-01', '2026-12-15')).toEqual({
      gte: new Date('2026-12-01T03:00:00.000Z'),
      lt: new Date('2026-12-16T03:00:00.000Z'),
    });
  });

  it('test_should_leave_end_open_given_only_from', () => {
    expect(optionalRange('2026-12-01', undefined)).toEqual({
      gte: new Date('2026-12-01T03:00:00.000Z'),
    });
    expect(optionalRange(undefined, undefined)).toBeUndefined();
  });

  it('test_should_reject_given_from_after_to', () => {
    expect(() => optionalRange('2026-12-15', '2026-12-01')).toThrow(
      BadRequestException,
    );
  });
});
