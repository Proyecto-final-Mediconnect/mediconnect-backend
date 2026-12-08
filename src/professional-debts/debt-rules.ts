import { Prisma } from '../../generated/prisma/client';
import { commissionAmount } from '../commission/commission';

/**
 * ADR-019 §5 — Reglas de la deuda del profesional, sin base ni MercadoPago.
 *
 * La deuda nace cuando un reembolso de un pago `SPLIT` no se pudo hacer porque
 * el profesional no tenía saldo, y la plataforma le pagó al paciente.
 */

/**
 * Lo que debe el profesional por un reembolso que cubrió la plataforma: el
 * reembolso menos la parte de la comisión, que la plataforma devuelve de su
 * propia cuenta. Con el split, MercadoPago reparte el reembolso en la misma
 * proporción que el cobro.
 */
export function debtForRefund(
  refundAmount: Prisma.Decimal.Value,
  commissionPercent: Prisma.Decimal.Value | null,
): Prisma.Decimal {
  const refund = new Prisma.Decimal(refundAmount);
  return commissionPercent == null
    ? refund
    : refund.minus(commissionAmount(refund, commissionPercent));
}

/**
 * Lo máximo que se le descuenta de un cobro: el `capPercent` del bruto,
 * redondeado al centavo **hacia abajo**, para no pasarse nunca del tope.
 */
export function recoveryCap(
  gross: Prisma.Decimal.Value,
  capPercent: Prisma.Decimal.Value,
): Prisma.Decimal {
  return new Prisma.Decimal(gross)
    .times(capPercent)
    .dividedBy(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
}

/**
 * Cómo se reparte un monto recuperado entre las deudas abiertas: de la más
 * vieja a la más nueva, así la que está más cerca de la baja se salda primero.
 * Las deudas tienen que venir ordenadas por antigüedad.
 */
export function allocateRecovery(
  debts: { id: string; balance: Prisma.Decimal }[],
  max: Prisma.Decimal.Value,
): { id: string; amount: Prisma.Decimal }[] {
  let remaining = new Prisma.Decimal(max);
  const parts: { id: string; amount: Prisma.Decimal }[] = [];
  for (const debt of debts) {
    if (remaining.lte(0)) break;
    const amount = Prisma.Decimal.min(debt.balance, remaining);
    if (amount.lte(0)) continue;
    parts.push({ id: debt.id, amount });
    remaining = remaining.minus(amount);
  }
  return parts;
}

/**
 * Filtro del catálogo y de la reserva: fuera los profesionales con una deuda
 * abierta cuya fecha de baja ya pasó (ADR-019 §5, punto 4). Vuelven solos al
 * saldarla: no hay job ni estado que revertir.
 */
export function withoutOverdueDebt(now: Date): Prisma.ProfessionalWhereInput {
  return { debts: { none: { status: 'ABIERTA', delist_at: { lte: now } } } };
}
