import {
  atArgentina,
  buildPresentationPlan,
  checkPlan,
  DEMO_PATIENT,
  isSyntheticEmail,
  OTHER_PATIENTS,
  planId,
  PROFESSIONALS,
  type PlanInput,
} from './presentation-plan';

/** 21/12/2026 15:00 en Argentina. */
const NOW = new Date('2026-12-21T18:00:00.000Z');

const INPUT: PlanInput = {
  now: NOW,
  // Ana cobra barato a propósito: en la demo se paga con plata real.
  prices: {
    ana: 100,
    lucia: 9500,
    martin: 42000,
    carolina: 24000,
    diego: 16000,
  },
  commission: { firstPercent: 10, followUpPercent: 5 },
};

describe('plan de datos de la presentación (ENG-283)', () => {
  const plan = buildPresentationPlan(INPUT);

  it('test_should_pass_all_checks_given_default_input', () => {
    expect(checkPlan(plan, NOW)).toEqual([]);
  });

  it('test_should_give_ana_more_than_five_upcoming_given_demo_of_eng_274', () => {
    const proximos = plan.appointments.filter(
      (a) =>
        a.professional === 'ana' &&
        a.status === 'CONFIRMADO' &&
        a.scheduledAt > NOW,
    );
    expect(proximos.length).toBeGreaterThan(5);
    // Hoy queda libre para reservar y pagar en vivo.
    const hoy = atArgentina(NOW, 0, '00:00');
    const manana = atArgentina(NOW, 1, '00:00');
    expect(
      proximos.some((a) => a.scheduledAt >= hoy && a.scheduledAt < manana),
    ).toBe(false);
  });

  it('test_should_cover_payments_commissions_and_refunds_given_filters', () => {
    expect(plan.payments.length).toBeGreaterThanOrEqual(20);
    expect(new Set(plan.payments.map((p) => p.commissionPercent))).toEqual(
      new Set([10, 5]),
    );
    expect(plan.payments.some((p) => p.releaseAt > NOW)).toBe(true);
    expect(plan.payments.some((p) => p.releaseAt <= NOW)).toBe(true);
    const [total, parcial] = plan.refunds;
    const pago = (id: string) => plan.payments.find((p) => p.id === id)!;
    expect(total.amount).toBe(pago(total.paymentId).amount);
    expect(pago(total.paymentId).status).toBe('REEMBOLSADO');
    expect(parcial.amount).toBe(pago(parcial.paymentId).amount / 2);
    expect(pago(parcial.paymentId).status).toBe('APROBADO');
  });

  it('test_should_keep_ana_price_given_real_payment_demo', () => {
    for (const a of plan.appointments.filter((x) => x.professional === 'ana')) {
      expect(a.price).toBe(100);
    }
  });

  it('test_should_use_synthetic_accounts_given_demo_data', () => {
    const emails = [
      DEMO_PATIENT.email,
      ...Object.values(PROFESSIONALS),
      ...Object.values(OTHER_PATIENTS),
    ];
    for (const e of emails) expect(isSyntheticEmail(e)).toBe(true);
    // Una casilla real cualquiera no pasa: el seed no la toca.
    expect(isSyntheticEmail('alguien@gmail.com')).toBe(false);
    expect(isSyntheticEmail('mediconnecttesis@gmail.com')).toBe(false);
    expect(DEMO_PATIENT.dni.startsWith('900')).toBe(true);
    expect(DEMO_PATIENT.phone).toContain('5555');
  });

  it('test_should_produce_same_ids_given_repeated_runs', () => {
    const otraVez = buildPresentationPlan({
      ...INPUT,
      now: new Date(NOW.getTime() + 86_400_000),
    });
    expect(otraVez.appointments.map((a) => a.id)).toEqual(
      plan.appointments.map((a) => a.id),
    );
    expect(otraVez.payments.map((p) => p.id)).toEqual(
      plan.payments.map((p) => p.id),
    );
    expect(checkPlan(otraVez, new Date(NOW.getTime() + 86_400_000))).toEqual(
      [],
    );
  });

  it('test_should_be_uuid_v4_given_parse_uuid_pipe', () => {
    expect(planId('turno:ana-1')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('test_should_report_problem_given_too_few_upcoming', () => {
    const corto = {
      ...plan,
      appointments: plan.appointments.filter((a) => !a.key.startsWith('ana-')),
    };
    expect(checkPlan(corto, NOW)).toContain(
      'Ana necesita más de cinco turnos próximos.',
    );
  });

  it('test_should_place_times_in_argentina_given_utc_server', () => {
    // 09:30 en Argentina son las 12:30 UTC.
    expect(atArgentina(NOW, 1, '09:30').toISOString()).toBe(
      '2026-12-22T12:30:00.000Z',
    );
  });
});
