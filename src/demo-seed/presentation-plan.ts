import { createHash } from 'node:crypto';
import { paymentBreakdown } from '../commission/commission';

/**
 * Datos de la presentación técnica (ENG-283).
 *
 * Este archivo es solo el **plan**: qué turnos, cobros, reembolsos, reseñas e
 * historia clínica se cargan, calculado a partir de `now`. No toca la base, y
 * por eso se puede testear. Lo escribe `prisma/seed-presentacion.ts`.
 *
 * Reglas que explican las decisiones de abajo:
 *
 * - **Todo es sintético.** Nombres, DNI y teléfonos inventados; las cuentas son
 *   de `@mediconnect.test` (TLD reservado, RFC 2606) salvo el paciente de la
 *   demo, que usa un alias de la casilla del equipo para que lleguen los mails.
 * - **Ids determinísticos.** Cada fila sale de una clave (`turno:ana-1`), así
 *   que correrlo de nuevo reemplaza lo mismo en vez de duplicarlo.
 * - **Fechas relativas a hoy.** Se corre antes de la demo y queda fresco.
 * - **Ningún pago tiene id de MercadoPago.** La conciliación (ENG-254) saltea
 *   los pagos sin id; con uno inventado los consultaría y los marcaría como
 *   diferencias en Recaudación.
 */

export const PLAN_NAMESPACE = 'mediconnect-presentacion-eng283';

/** El paciente nuevo de la demo: la HC de Julián tiene pruebas selladas. */
export const DEMO_PATIENT = {
  key: 'tomas',
  email: 'mediconnecttesis+paciente@gmail.com',
  firstName: 'Tomás',
  lastName: 'Herrera',
  // Rango que no usa el RENAPER para personas: no choca con un DNI real.
  dni: '90000283',
  birthDate: '1990-06-14',
  phone: '+54 11 5555-0283',
  address: 'Av. Ejemplo 1234, CABA',
} as const;

export const PROFESSIONALS = {
  ana: 'pro.demo@mediconnect.test',
  lucia: 'pro.eng48@mediconnect.test',
  martin: 'pro.cardio@mediconnect.test',
  carolina: 'pro.derma@mediconnect.test',
  diego: 'pro.psico@mediconnect.test',
} as const;

export const OTHER_PATIENTS = {
  marina: 'paciente.dos@mediconnect.test',
  ernesto: 'paciente.tres@mediconnect.test',
} as const;

export type ProfessionalKey = keyof typeof PROFESSIONALS;
export type PatientKey = typeof DEMO_PATIENT.key | keyof typeof OTHER_PATIENTS;

/** Solo estas cuentas se pueden crear o tocar desde el seed. */
export function isSyntheticEmail(email: string): boolean {
  return email.endsWith('@mediconnect.test') || email === DEMO_PATIENT.email;
}

/**
 * UUID v4 válido y determinístico. Los controllers validan los ids con
 * `ParseUUIDPipe` versión 4: con otro nibble de versión, la API responde 400.
 */
export function planId(key: string): string {
  const h = createHash('sha256')
    .update(`${PLAN_NAMESPACE}:${key}`)
    .digest('hex');
  const version = `4${h.slice(13, 16)}`;
  const variant = `${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}`;
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    version,
    variant,
    h.slice(20, 32),
  ].join('-');
}

/** Argentina es UTC-3 todo el año: la hora local se pasa a UTC sumando 3. */
export function atArgentina(now: Date, dayOffset: number, hhmm: string): Date {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
  }).format(now);
  const base = new Date(`${today}T${hhmm}:00.000-03:00`);
  return new Date(base.getTime() + dayOffset * 86_400_000);
}

/** Costo de MercadoPago aproximado (tarifa más IVA) para el desglose de demo. */
export const DEMO_MP_FEE_RATE = 0.0761;
/** Días hasta que MercadoPago libera un cobro, en el plan de demo. */
export const DEMO_RELEASE_DAYS = 14;
export const SLOT_MINUTES = 30;

export interface PlannedAppointment {
  key: string;
  id: string;
  patient: PatientKey;
  professional: ProfessionalKey;
  scheduledAt: Date;
  status: 'CONFIRMADO' | 'COMPLETADO' | 'CANCELADO';
  price: number;
  isFirstConsultation: boolean;
  commissionPercent: number;
  cancelledBy?: 'PACIENTE';
  cancelledAt?: Date;
  cancellationReason?: string;
}

export interface PlannedPayment {
  id: string;
  appointmentId: string;
  amount: number;
  status: 'APROBADO' | 'REEMBOLSADO';
  confirmedAt: Date;
  commissionPercent: number;
  commission: number;
  mercadopagoFee: number;
  net: number;
  releaseAt: Date;
}

export interface PlannedRefund {
  id: string;
  paymentId: string;
  amount: number;
  reason: string;
  processedAt: Date;
}

export interface PlannedReview {
  id: string;
  appointmentId: string;
  patient: PatientKey;
  professional: ProfessionalKey;
  rating: number;
  comment: string;
  createdAt: Date;
}

export interface PlannedEntry {
  appointmentKey: string;
  professional: ProfessionalKey;
  entryType: 'CONSULTA' | 'DIAGNOSTICO' | 'PRESCRIPCION' | 'ESTUDIO';
  reason: string;
  findings?: string;
  diagnosis?: string;
  plan?: string;
}

export interface PresentationPlan {
  appointments: PlannedAppointment[];
  payments: PlannedPayment[];
  refunds: PlannedRefund[];
  reviews: PlannedReview[];
  /** Historia clínica del paciente de la demo, en orden. */
  entries: PlannedEntry[];
}

export interface PlanInput {
  now: Date;
  /** Precio vigente de cada profesional: el de Ana no se toca (paga real). */
  prices: Record<ProfessionalKey, number>;
  commission: { firstPercent: number; followUpPercent: number };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

type Spec = [
  key: string,
  patient: PatientKey,
  professional: ProfessionalKey,
  dayOffset: number,
  hhmm: string,
  first: boolean,
];

/**
 * Ana tiene ocho turnos próximos: el panel muestra seis y "Mostrar 2 turnos
 * más" (ENG-274). Mañana tiene varios para que el día se vea cargado. Hoy no
 * se carga nada: no se sabe a qué hora es la demo y el horario tiene que
 * quedar libre para reservar y pagar en vivo.
 */
const UPCOMING: Spec[] = [
  ['ana-1', 'tomas', 'ana', 1, '09:30', false],
  ['ana-2', 'marina', 'ana', 1, '10:00', false],
  ['ana-3', 'ernesto', 'ana', 1, '11:30', false],
  ['ana-4', 'marina', 'ana', 1, '16:00', false],
  ['ana-5', 'ernesto', 'ana', 2, '09:00', false],
  ['ana-6', 'tomas', 'ana', 2, '17:30', false],
  ['ana-7', 'marina', 'ana', 3, '12:00', false],
  ['ana-8', 'ernesto', 'ana', 5, '18:00', false],
  ['martin-1', 'tomas', 'martin', 4, '10:30', false],
];

/** Consultas hechas en los últimos tres meses: cobros, filtros y HC. */
const PAST: Spec[] = [
  ['tomas-martin', 'tomas', 'martin', -45, '10:00', true],
  ['tomas-diego', 'tomas', 'diego', -30, '18:00', true],
  ['tomas-ana-1', 'tomas', 'ana', -20, '11:00', true],
  ['tomas-ana-2', 'tomas', 'ana', -7, '11:00', false],
  ['marina-ana-1', 'marina', 'ana', -80, '09:30', true],
  ['marina-ana-2', 'marina', 'ana', -50, '09:30', false],
  ['marina-ana-3', 'marina', 'ana', -15, '16:30', false],
  ['ernesto-ana-1', 'ernesto', 'ana', -60, '17:00', true],
  ['ernesto-ana-2', 'ernesto', 'ana', -3, '17:00', false],
  ['marina-martin', 'marina', 'martin', -65, '12:00', true],
  ['ernesto-lucia', 'ernesto', 'lucia', -25, '15:00', true],
  ['marina-diego', 'marina', 'diego', -9, '19:00', true],
];

/** Cancelaciones del paciente: una con reembolso total y otra parcial. */
const CANCELLED: Spec[] = [
  ['tomas-lucia', 'tomas', 'lucia', -10, '15:30', true],
  ['marina-carolina', 'marina', 'carolina', -12, '10:00', true],
];

export function buildPresentationPlan(input: PlanInput): PresentationPlan {
  const { now, prices, commission } = input;
  const appointments: PlannedAppointment[] = [];
  const payments: PlannedPayment[] = [];
  const refunds: PlannedRefund[] = [];

  const appointment = (
    [key, patient, professional, day, hhmm, first]: Spec,
    status: PlannedAppointment['status'],
  ): PlannedAppointment => ({
    key,
    id: planId(`turno:${key}`),
    patient,
    professional,
    scheduledAt: atArgentina(now, day, hhmm),
    status,
    price: prices[professional],
    isFirstConsultation: first,
    commissionPercent: first
      ? commission.firstPercent
      : commission.followUpPercent,
  });

  const pay = (a: PlannedAppointment, status: PlannedPayment['status']) => {
    // Se pagó al reservar, una semana antes del turno (o ya, si es antes).
    const booked = new Date(
      Math.min(a.scheduledAt.getTime() - 7 * 86_400_000, now.getTime()),
    );
    const fee = round2(a.price * DEMO_MP_FEE_RATE);
    const b = paymentBreakdown({
      gross: a.price,
      commissionPercent: a.commissionPercent,
      mercadopagoFee: fee,
    });
    const payment: PlannedPayment = {
      id: planId(`pago:${a.key}`),
      appointmentId: a.id,
      amount: a.price,
      status,
      confirmedAt: booked,
      commissionPercent: a.commissionPercent,
      commission: b.commission.toNumber(),
      mercadopagoFee: fee,
      net: b.net!.toNumber(),
      releaseAt: new Date(booked.getTime() + DEMO_RELEASE_DAYS * 86_400_000),
    };
    payments.push(payment);
    return payment;
  };

  for (const s of UPCOMING) pay(push(appointment(s, 'CONFIRMADO')), 'APROBADO');
  for (const s of PAST) pay(push(appointment(s, 'COMPLETADO')), 'APROBADO');

  const [total, partial] = CANCELLED.map((s) => {
    const a = appointment(s, 'CANCELADO');
    a.cancelledBy = 'PACIENTE';
    return push(a);
  });

  // Total: canceló con más de 24 h, le corresponde el 100 %.
  total.cancelledAt = new Date(total.scheduledAt.getTime() - 48 * 3_600_000);
  total.cancellationReason = 'Me surgió un viaje de trabajo.';
  const pTotal = pay(total, 'REEMBOLSADO');
  refunds.push({
    id: planId('reembolso:total'),
    paymentId: pTotal.id,
    amount: pTotal.amount,
    reason: 'Cancelación del paciente con más de 24 h: 100 %.',
    processedAt: total.cancelledAt,
  });

  // Parcial: canceló con 10 h, entre 6 y 24 h, le corresponde el 50 %.
  partial.cancelledAt = new Date(
    partial.scheduledAt.getTime() - 10 * 3_600_000,
  );
  partial.cancellationReason = 'No llego del trabajo.';
  const pPartial = pay(partial, 'APROBADO');
  refunds.push({
    id: planId('reembolso:parcial'),
    paymentId: pPartial.id,
    amount: round2(pPartial.amount / 2),
    reason: 'Cancelación del paciente con entre 6 y 24 h: 50 %.',
    processedAt: partial.cancelledAt,
  });

  const byKey = new Map(appointments.map((a) => [a.key, a]));
  const review = (
    key: string,
    rating: number,
    comment: string,
  ): PlannedReview => {
    const a = byKey.get(key)!;
    return {
      id: planId(`resena:${key}`),
      appointmentId: a.id,
      patient: a.patient,
      professional: a.professional,
      rating,
      comment,
      createdAt: new Date(a.scheduledAt.getTime() + 2 * 3_600_000),
    };
  };

  return {
    appointments,
    payments,
    refunds,
    reviews: [
      review(
        'tomas-ana-1',
        5,
        'Muy clara para explicar y puntual. Me llevé un plan concreto.',
      ),
      review(
        'tomas-martin',
        4,
        'Buena atención. La videollamada se cortó una vez, pero retomamos enseguida.',
      ),
      review('marina-ana-1', 5, 'Excelente. Respondió todas mis dudas.'),
      review('ernesto-lucia', 4, 'Atenta y ordenada.'),
    ],
    entries: [
      {
        appointmentKey: 'tomas-martin',
        professional: 'martin',
        entryType: 'ESTUDIO',
        reason: 'Palpitaciones ocasionales al hacer ejercicio.',
        findings:
          'Electrocardiograma de reposo: ritmo sinusal, 72 lpm, sin alteraciones agudas.',
        diagnosis: 'Electrocardiograma normal.',
        plan: 'Ergometría si los síntomas persisten. Control en 3 meses.',
      },
      {
        appointmentKey: 'tomas-diego',
        professional: 'diego',
        entryType: 'CONSULTA',
        reason: 'Dificultad para dormir en las últimas semanas.',
        findings: 'Refiere estrés laboral. Sin antecedentes psiquiátricos.',
        diagnosis: 'Insomnio de conciliación asociado a estrés.',
        plan: 'Higiene del sueño y registro de horarios. Nueva consulta en 4 semanas.',
      },
      {
        appointmentKey: 'tomas-ana-1',
        professional: 'ana',
        entryType: 'DIAGNOSTICO',
        reason: 'Control clínico anual.',
        findings:
          'Presión arterial 142/88 mmHg en dos tomas. Resto del examen normal.',
        diagnosis:
          'Hipertensión arterial grado 1, a confirmar con registros domiciliarios.',
        plan: 'Registro de presión en casa durante 2 semanas. Reducir sal.',
      },
      {
        appointmentKey: 'tomas-ana-2',
        professional: 'ana',
        entryType: 'PRESCRIPCION',
        reason: 'Control de presión arterial con registros domiciliarios.',
        findings: 'Promedio domiciliario 138/86 mmHg.',
        diagnosis: 'Hipertensión arterial grado 1 confirmada.',
        plan: 'Enalapril 5 mg cada 24 h. Control en 30 días.',
      },
    ],
  };

  function push(a: PlannedAppointment) {
    appointments.push(a);
    return a;
  }
}

/**
 * Lo que la demo necesita para funcionar. Devuelve los problemas; vacío es OK.
 * Lo usa el test y lo vuelve a correr el seed antes de escribir.
 */
export function checkPlan(plan: PresentationPlan, now: Date): string[] {
  const problems: string[] = [];
  const upcomingAna = plan.appointments.filter(
    (a) =>
      a.professional === 'ana' &&
      a.status === 'CONFIRMADO' &&
      a.scheduledAt > now,
  );
  if (upcomingAna.length <= 5)
    problems.push('Ana necesita más de cinco turnos próximos.');

  const ids = [
    ...plan.appointments.map((a) => a.id),
    ...plan.payments.map((p) => p.id),
    ...plan.refunds.map((r) => r.id),
    ...plan.reviews.map((r) => r.id),
  ];
  if (new Set(ids).size !== ids.length) problems.push('Hay ids repetidos.');

  const slots = plan.appointments.map(
    (a) => `${a.professional}|${a.scheduledAt.toISOString()}`,
  );
  if (new Set(slots).size !== slots.length)
    problems.push('Dos turnos del mismo profesional a la misma hora.');

  if (plan.refunds.length < 2)
    problems.push('Faltan reembolsos (total y parcial).');
  for (const p of plan.payments) {
    if (Math.abs(p.amount - p.commission - p.mercadopagoFee - p.net) > 0.005) {
      problems.push(`El desglose del pago ${p.id} no suma.`);
    }
  }
  const months = new Set(
    plan.payments.map((p) => p.confirmedAt.toISOString().slice(0, 7)),
  );
  if (months.size < 3)
    problems.push('Los cobros tienen que cubrir al menos tres meses.');
  if (plan.entries.length === 0)
    problems.push('Falta historia clínica del paciente de la demo.');
  return problems;
}
