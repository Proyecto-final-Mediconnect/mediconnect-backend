import {
  Prisma,
  type payment_model,
  type payment_status,
} from '../../generated/prisma/client';
import type { MercadoPagoPayment } from './mercadopago.service';

/**
 * ENG-254 — Comparación de un pago nuestro con lo que informa MercadoPago.
 *
 * Funciones puras: no leen la base ni hablan con MercadoPago. El job
 * (`PaymentReconciliationService`) junta los datos, llama acá y escribe.
 */

/** Los campos que se concilian. Son los valores del CHECK de la migración. */
export const RECONCILIATION_FIELDS = [
  'status',
  'amount',
  'mercadopago_fee',
  'money_release_date',
  'collector_id',
  'marketplace_fee',
] as const;

export type ReconciliationField = (typeof RECONCILIATION_FIELDS)[number];

/** Un pago tal como lo tenemos registrado, con lo que hace falta comparar. */
export interface RecordedPayment {
  status: payment_status;
  model: payment_model;
  amount: Prisma.Decimal;
  collector_id: string | null;
  commission_amount: Prisma.Decimal | null;
  mercadopago_fee: Prisma.Decimal | null;
  net_amount: Prisma.Decimal | null;
  money_release_date: Date | null;
  debt_recovered_amount: Prisma.Decimal | null;
  /**
   * Con split, lo que se le pidió a MercadoPago que retenga para la plataforma
   * al crear la preferencia. `null` sin split o en los pagos anteriores a la
   * columna.
   */
  marketplace_fee: Prisma.Decimal | null;
}

export type ReportedPayment = Pick<
  MercadoPagoPayment,
  | 'status'
  | 'transactionAmount'
  | 'mercadopagoFee'
  | 'moneyReleaseDate'
  | 'collectorId'
  | 'marketplaceFee'
  | 'transactionAmountRefunded'
>;

/** Una diferencia: lo registrado (`expected`) contra lo informado (`actual`). */
export interface Discrepancy {
  field: ReconciliationField;
  expected: string | null;
  actual: string | null;
}

/**
 * Lo que se completa sin generar diferencia: datos del desglose que todavía no
 * teníamos. Nunca incluye el monto cobrado.
 */
export interface BreakdownFill {
  mercadopago_fee?: Prisma.Decimal;
  money_release_date?: Date;
  collector_id?: string;
  net_amount?: Prisma.Decimal;
}

export interface PaymentComparison {
  discrepancies: Discrepancy[];
  fill: BreakdownFill;
}

/**
 * Los estados de MercadoPago que corresponden a cada estado nuestro. Un
 * reembolso parcial deja el pago `approved` en MercadoPago y `APROBADO` acá.
 * `charged_back` es `CONTRACARGO` (ENG-260): mientras el webhook no lo
 * registró, sigue siendo una diferencia.
 */
const MATCHING_STATUSES: Record<payment_status, readonly string[]> = {
  PENDIENTE: ['pending', 'in_process', 'authorized'],
  APROBADO: ['approved'],
  RECHAZADO: ['rejected', 'cancelled'],
  REEMBOLSADO: ['refunded'],
  CONTRACARGO: ['charged_back'],
};

function money(value: Prisma.Decimal.Value): string {
  return new Prisma.Decimal(value).toFixed(2);
}

function sameMoney(a: Prisma.Decimal.Value, b: Prisma.Decimal.Value): boolean {
  return new Prisma.Decimal(a)
    .toDecimalPlaces(2)
    .equals(new Prisma.Decimal(b).toDecimalPlaces(2));
}

/**
 * Compara un pago con lo que informa MercadoPago.
 *
 * - Estado, monto y cuenta que cobró: cualquier diferencia se registra.
 * - Costo de MercadoPago y fecha de liberación: si no los teníamos, se
 *   completan (y el neto con ellos) sin generar diferencia; si los teníamos y
 *   cambiaron, es una diferencia. La fecha de liberación se compara por día
 *   (hora de Argentina): un cambio de horario dentro del día no es diferencia.
 * - Con split y el pago aprobado de los dos lados, lo que se quedó la
 *   plataforma (`application_fee`) contra el `marketplace_fee` con el que se
 *   creó la preferencia. No contra comisión + deuda recuperada: el webhook
 *   reemplaza la deuda planificada por la que de verdad se recuperó, pero
 *   MercadoPago retuvo la planificada. Un pago pendiente o rechazado no trae
 *   `application_fee`, y uno sin el valor guardado (anterior a la columna) no
 *   tiene contra qué comparar: en los dos casos no se mira.
 *
 * Nunca propone cambiar el monto cobrado: una diferencia ahí la resuelve una
 * persona.
 */
export function comparePayment(
  recorded: RecordedPayment,
  reported: ReportedPayment,
): PaymentComparison {
  const discrepancies: Discrepancy[] = [];
  const fill: BreakdownFill = {};

  if (!MATCHING_STATUSES[recorded.status].includes(reported.status)) {
    discrepancies.push({
      field: 'status',
      expected: recorded.status,
      actual: reported.status,
    });
  }

  if (!sameMoney(recorded.amount, reported.transactionAmount)) {
    discrepancies.push({
      field: 'amount',
      expected: money(recorded.amount),
      actual: money(reported.transactionAmount),
    });
  }

  if (reported.mercadopagoFee != null) {
    if (recorded.mercadopago_fee == null) {
      fill.mercadopago_fee = new Prisma.Decimal(
        reported.mercadopagoFee,
      ).toDecimalPlaces(2);
    } else if (!sameMoney(recorded.mercadopago_fee, reported.mercadopagoFee)) {
      discrepancies.push({
        field: 'mercadopago_fee',
        expected: money(recorded.mercadopago_fee),
        actual: money(reported.mercadopagoFee),
      });
    }
  } else if (recorded.mercadopago_fee != null) {
    discrepancies.push({
      field: 'mercadopago_fee',
      expected: money(recorded.mercadopago_fee),
      actual: null,
    });
  }

  const reportedRelease = reported.moneyReleaseDate
    ? new Date(reported.moneyReleaseDate)
    : null;
  // ENG-290: al reembolsar (total o parcial), MercadoPago mueve la fecha de
  // liberación. No es una diferencia: el pago ya no va a cambiar y la alarma
  // quedaría abierta para siempre. El monto y el estado se siguen comparando.
  if (wasRefunded(recorded, reported)) {
    if (recorded.money_release_date == null && isValidDate(reportedRelease)) {
      fill.money_release_date = reportedRelease;
    }
  } else if (isValidDate(reportedRelease)) {
    if (recorded.money_release_date == null) {
      fill.money_release_date = reportedRelease;
    } else if (
      argentinaDay(recorded.money_release_date) !==
      argentinaDay(reportedRelease)
    ) {
      discrepancies.push({
        field: 'money_release_date',
        expected: recorded.money_release_date.toISOString(),
        actual: reportedRelease.toISOString(),
      });
    }
  } else if (recorded.money_release_date != null) {
    discrepancies.push({
      field: 'money_release_date',
      expected: recorded.money_release_date.toISOString(),
      actual: null,
    });
  }

  if (reported.collectorId != null) {
    if (recorded.collector_id == null) {
      fill.collector_id = reported.collectorId;
    } else if (recorded.collector_id !== reported.collectorId) {
      discrepancies.push({
        field: 'collector_id',
        expected: recorded.collector_id,
        actual: reported.collectorId,
      });
    }
  }

  if (
    recorded.model === 'SPLIT' &&
    recorded.status === 'APROBADO' &&
    reported.status === 'approved' &&
    recorded.marketplace_fee != null
  ) {
    if (
      reported.marketplaceFee == null ||
      !sameMoney(recorded.marketplace_fee, reported.marketplaceFee)
    ) {
      discrepancies.push({
        field: 'marketplace_fee',
        expected: money(recorded.marketplace_fee),
        actual:
          reported.marketplaceFee == null
            ? null
            : money(reported.marketplaceFee),
      });
    }
  }

  // El neto sale del costo de MercadoPago: si recién ahora lo tenemos, se
  // calcula igual que en el webhook (bruto − comisión − costo − deuda).
  if (
    fill.mercadopago_fee &&
    recorded.net_amount == null &&
    recorded.commission_amount != null
  ) {
    fill.net_amount = recorded.amount
      .minus(recorded.commission_amount)
      .minus(fill.mercadopago_fee)
      .minus(recorded.debt_recovered_amount ?? 0);
  }

  return { discrepancies, fill };
}

/** Hubo devolución, total o parcial, según nosotros o según MercadoPago. */
function wasRefunded(
  recorded: RecordedPayment,
  reported: ReportedPayment,
): boolean {
  return (
    recorded.status === 'REEMBOLSADO' ||
    reported.status === 'refunded' ||
    (reported.transactionAmountRefunded ?? 0) > 0
  );
}

function isValidDate(date: Date | null): date is Date {
  return date != null && !Number.isNaN(date.getTime());
}

/** Una diferencia que ya estaba registrada y sigue abierta. */
export interface OpenIssue {
  id: string;
  field: string;
  expected: string | null;
  actual: string | null;
}

export interface IssueChanges {
  /** Diferencias nuevas. */
  create: Discrepancy[];
  /** Abiertas que siguen, pero con otros valores: se actualizan. */
  update: { id: string; expected: string | null; actual: string | null }[];
  /** Abiertas que ya no aparecen: se cierran. */
  resolve: string[];
}

/**
 * Qué hacer con las diferencias de un pago dadas las que ya estaban abiertas.
 * Es lo que hace idempotente al job: una diferencia que ya está abierta no se
 * vuelve a crear (el índice único parcial de la migración es la red de
 * seguridad si dos corridas se cruzan).
 */
export function planIssueChanges(
  open: OpenIssue[],
  discrepancies: Discrepancy[],
): IssueChanges {
  const byField = new Map(open.map((issue) => [issue.field, issue]));
  const current = new Set(discrepancies.map((d) => d.field));
  const changes: IssueChanges = { create: [], update: [], resolve: [] };

  for (const d of discrepancies) {
    const existing = byField.get(d.field);
    if (!existing) {
      changes.create.push(d);
    } else if (
      existing.expected !== d.expected ||
      existing.actual !== d.actual
    ) {
      changes.update.push({
        id: existing.id,
        expected: d.expected,
        actual: d.actual,
      });
    }
  }
  for (const issue of open) {
    if (!current.has(issue.field as ReconciliationField)) {
      changes.resolve.push(issue.id);
    }
  }
  return changes;
}

const ARGENTINA_OFFSET_MS = 3 * 3_600_000;

/** El día (`AAAA-MM-DD`) de una fecha en hora de Argentina (UTC−3). */
export function argentinaDay(date: Date): string {
  return new Date(date.getTime() - ARGENTINA_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * El día anterior en hora de Argentina (UTC−3, sin horario de verano), como
 * rango `[from, to)` en UTC.
 */
export function previousArgentinaDay(now: Date): { from: Date; to: Date } {
  const local = new Date(now.getTime() - ARGENTINA_OFFSET_MS);
  const todayStartLocal = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  const to = new Date(todayStartLocal + ARGENTINA_OFFSET_MS);
  return { from: new Date(to.getTime() - 86_400_000), to };
}
