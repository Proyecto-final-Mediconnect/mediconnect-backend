import { Prisma } from '../../generated/prisma/client';

/**
 * ADR-019 §2 — Comisión de la plataforma y desglose de un pago.
 *
 * Todo en `Decimal`: con `number`, 18000 × 0,1 no siempre da 1800 exacto y el
 * desglose tiene que cerrar al centavo contra lo que informa MercadoPago.
 */

/**
 * Los turnos que hacen que el próximo ya no sea "primera consulta". Los
 * reservados sin pagar no cuentan: si no se pagan se liberan solos. Los
 * cancelados y liberados tampoco: la consulta nunca pasó.
 */
export const PRIOR_CONSULTATION_STATUSES = [
  'CONFIRMADO',
  'A_REPROGRAMAR',
  'COMPLETADO',
  'NO_ASISTIO',
] as const;

export interface CommissionRates {
  firstPercent: Prisma.Decimal;
  followUpPercent: Prisma.Decimal;
}

/** El porcentaje que corresponde según sea o no la primera consulta. */
export function commissionPercentFor(
  rates: CommissionRates,
  isFirstConsultation: boolean,
): Prisma.Decimal {
  return isFirstConsultation ? rates.firstPercent : rates.followUpPercent;
}

/** `amount × percent / 100`, redondeado al centavo (mitad hacia arriba). */
export function commissionAmount(
  amount: Prisma.Decimal.Value,
  percent: Prisma.Decimal.Value,
): Prisma.Decimal {
  return new Prisma.Decimal(amount)
    .times(percent)
    .dividedBy(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

export interface PaymentBreakdown {
  gross: Prisma.Decimal;
  commissionPercent: Prisma.Decimal;
  commission: Prisma.Decimal;
  /** `null` hasta que MercadoPago informa el costo (al acreditar). */
  mercadopagoFee: Prisma.Decimal | null;
  /** Lo del profesional. `null` mientras no se conozca el costo de MercadoPago. */
  net: Prisma.Decimal | null;
}

/**
 * Desglose de un pago: bruto, comisión, costo de MercadoPago y neto del
 * profesional. El profesional absorbe la comisión y el costo de MercadoPago
 * (ADR-019 §2); el paciente paga el bruto.
 */
export function paymentBreakdown(params: {
  gross: Prisma.Decimal.Value;
  commissionPercent: Prisma.Decimal.Value;
  mercadopagoFee?: Prisma.Decimal.Value | null;
}): PaymentBreakdown {
  const gross = new Prisma.Decimal(params.gross);
  const commissionPercent = new Prisma.Decimal(params.commissionPercent);
  const commission = commissionAmount(gross, commissionPercent);
  const mercadopagoFee =
    params.mercadopagoFee == null
      ? null
      : new Prisma.Decimal(params.mercadopagoFee).toDecimalPlaces(2);
  return {
    gross,
    commissionPercent,
    commission,
    mercadopagoFee,
    net: mercadopagoFee ? gross.minus(commission).minus(mercadopagoFee) : null,
  };
}
