import { BOOKING_HORIZON_DAYS } from '../appointments/appointments.service';
import { MANUAL_CLOSE_HOURS_AFTER } from '../appointments/manual-close';
import { UNPAID_HOLD_MS } from '../appointments/unpaid-hold';
import { PLATFORM_CURRENCY } from '../common/currency';
import { LEGAL_VERSION } from '../legal/legal';
import { isSplitEnabled, splitStartsAt } from '../payments/split-rules';
import { CODE_TTL_MS, SESSION_TTL_MS } from '../medipass/medipass.config';
import {
  MAX_FULL_REFUND_HOURS,
  MAX_POLICY_HOURS,
  MIN_PARTIAL_REFUND_PERCENT,
} from '../professionals/cancellation-policy';
import {
  JOIN_GRACE_MINUTES_AFTER,
  JOIN_OPENS_MINUTES_BEFORE,
} from '../video/consultation.config';

/**
 * ENG-229 — Las reglas de negocio que la web y la app necesitan conocer, tal
 * como las aplica el backend.
 *
 * Antes cada cliente las tenía copiadas con un comentario "espeja el backend".
 * Ahora las lee de acá (`GET /config`), y los plazos de cada turno vienen en el
 * turno (`paymentDueAt`, `joinOpensAt`…). Esto es para lo que se muestra antes
 * de que exista el turno o el código: "tenés N minutos para pagar", "la agenda
 * se publica hasta N días", "el código cambia cada N minutos".
 *
 * Todos los valores salen de las mismas constantes que usa el backend: cambiar
 * una regla es cambiarla en un solo lugar.
 */
export interface PublicConfig {
  /** Moneda de la plataforma (ISO 4217). */
  currency: string;
  /** Versión vigente de los textos legales (ENG-140). */
  legalVersion: string;
  booking: {
    /** Días que se publican de agenda, contando hoy. */
    horizonDays: number;
    /** Minutos desde la reserva para pagar antes de que se libere el horario. */
    paymentWindowMinutes: number;
  };
  videoConsultation: {
    /** Minutos antes del turno en que se abre la sala. */
    opensMinutesBefore: number;
    /** Minutos después del final del turno en que se sigue pudiendo entrar. */
    graceMinutesAfter: number;
  };
  appointments: {
    /** Horas después del final en que el profesional todavía puede cerrarlo. */
    manualCloseHoursAfter: number;
  };
  medipass: {
    /** Cada cuántos minutos cambia el código del pase. */
    codeMinutes: number;
    /** Cuántos minutos dura un acceso de emergencia. */
    sessionMinutes: number;
  };
  /**
   * ENG-210 / ENG-212 — Comisión de la plataforma (ADR-019 §2), en %. La paga
   * el profesional: el paciente paga el precio publicado. Sale de
   * `platform_settings`, no de una constante.
   */
  commission: {
    firstConsultationPercent: number;
    followUpPercent: number;
    /** Quién paga la comisión: el paciente paga siempre el precio publicado. */
    paidBy: 'PROFESIONAL';
  };
  /**
   * ENG-255 (ADR-019 §9) — El cobro con split. Con `enabled`, el profesional sin
   * cuenta de MercadoPago vinculada no aparece en el catálogo; `startsAt` es la
   * fecha anunciada para prenderlo (ISO), o `null` si no hay ninguna.
   */
  paymentsSplit: {
    enabled: boolean;
    startsAt: string | null;
  };
  cancellationPolicy: {
    /** Tope de horas de anticipación configurables. */
    maxHours: number;
    /** La devolución total tiene que aplicar al menos desde estas horas antes. */
    maxFullRefundHours: number;
    /** La devolución parcial es de al menos este porcentaje. */
    minPartialRefundPercent: number;
  };
}

const MINUTE_MS = 60_000;

/**
 * ENG-255: el split, tal como lo leen el catálogo y la reserva
 * (`isSplitEnabled`), más la fecha anunciada. Sale del entorno al pedirlo.
 */
export function paymentsSplitConfig(
  env: NodeJS.ProcessEnv = process.env,
): PublicConfig['paymentsSplit'] {
  return {
    enabled: isSplitEnabled(env),
    startsAt: splitStartsAt(env.PAYMENTS_SPLIT_STARTS_AT),
  };
}

/**
 * Lo que sale de constantes del código. La comisión y el split se suman al
 * pedirla.
 */
export const PUBLIC_CONFIG: Readonly<
  Omit<PublicConfig, 'commission' | 'paymentsSplit'>
> = Object.freeze({
  currency: PLATFORM_CURRENCY,
  legalVersion: LEGAL_VERSION,
  booking: {
    horizonDays: BOOKING_HORIZON_DAYS,
    paymentWindowMinutes: UNPAID_HOLD_MS / MINUTE_MS,
  },
  videoConsultation: {
    opensMinutesBefore: JOIN_OPENS_MINUTES_BEFORE,
    graceMinutesAfter: JOIN_GRACE_MINUTES_AFTER,
  },
  appointments: { manualCloseHoursAfter: MANUAL_CLOSE_HOURS_AFTER },
  medipass: {
    codeMinutes: CODE_TTL_MS / MINUTE_MS,
    sessionMinutes: SESSION_TTL_MS / MINUTE_MS,
  },
  cancellationPolicy: {
    maxHours: MAX_POLICY_HOURS,
    maxFullRefundHours: MAX_FULL_REFUND_HOURS,
    minPartialRefundPercent: MIN_PARTIAL_REFUND_PERCENT,
  },
});
