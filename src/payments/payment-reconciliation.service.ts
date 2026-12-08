import { Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MercadoPagoAccountService } from './mercadopago-account.service';
import { MercadoPagoService, tokenArg } from './mercadopago.service';
import {
  type BreakdownFill,
  comparePayment,
  type IssueChanges,
  planIssueChanges,
  previousArgentinaDay,
  type ReconciliationField,
} from './payment-reconciliation';

/** Lo que devuelve el job: cantidades, nunca datos de pagos. */
export interface ReconciliationSummary {
  /** Pagos comparados con MercadoPago. */
  checked: number;
  /** Diferencias nuevas registradas. */
  issues: number;
  /** Pagos a los que se les completó el desglose. */
  filled: number;
  /** Diferencias que ya no aparecen y se cerraron. */
  resolved: number;
  /** Pagos con split cuyo profesional no tiene una cuenta que sirva. */
  skipped: number;
  /** Pagos que MercadoPago no pudo devolver (quedan en Sentry). */
  failed: number;
}

/** Una diferencia abierta, para el panel del administrador. */
export interface ReconciliationIssueView {
  id: string;
  field: ReconciliationField;
  expected: string | null;
  actual: string | null;
  detectedAt: string;
  payment: {
    id: string;
    mercadopagoPaymentId: string | null;
    model: 'CENTRALIZADO' | 'SPLIT';
  };
  appointment: { id: string; scheduledAt: string };
  professional: { id: string; firstName: string; lastName: string };
}

/**
 * Tope de pagos por corrida. Cada uno es un request a MercadoPago, en serie; lo
 * que no entra se toma en la corrida siguiente.
 */
const MAX_PAYMENTS_PER_RUN = 200;

/** Hasta cuántos días atrás se sigue intentando completar un desglose. */
const INCOMPLETE_LOOKBACK_DAYS = 30;

const DUE_PAYMENT_SELECT = {
  id: true,
  mercadopago_payment_id: true,
  status: true,
  model: true,
  amount: true,
  collector_id: true,
  commission_amount: true,
  mercadopago_fee: true,
  net_amount: true,
  money_release_date: true,
  debt_recovered_amount: true,
  appointment: { select: { professional_id: true } },
  reconciliation_issues: {
    where: { resolved_at: null },
    select: { id: true, field: true, expected: true, actual: true },
  },
} satisfies Prisma.PaymentSelect;

type DuePayment = Prisma.PaymentGetPayload<{
  select: typeof DUE_PAYMENT_SELECT;
}>;

/** El profesional de un pago con split no tiene una cuenta que sirva. */
class UnusableAccountError extends Error {}

/**
 * ENG-254 — Conciliación diaria de los pagos con MercadoPago.
 *
 * La dispara `pg_cron` (job `reconcile-payments`). Vuelve a pedirle a
 * MercadoPago los pagos del día anterior, los que tienen el desglose
 * incompleto y los que tienen una diferencia abierta, y registra cada
 * diferencia en `payment_reconciliation_issues`. Lo que todavía no teníamos del
 * desglose (costo de MercadoPago, fecha de liberación, cuenta que cobró) se
 * completa sin generar diferencia; el monto cobrado no se toca nunca.
 *
 * Idempotente: una diferencia abierta no se vuelve a crear (índice único
 * parcial sobre `(payment_id, field)` y `skipDuplicates`). Un pago que falla no
 * corta la corrida: queda en Sentry y se sigue con los demás.
 */
@Injectable()
export class PaymentReconciliationService {
  private readonly logger = new Logger(PaymentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mercadopago: MercadoPagoService,
    private readonly accounts: MercadoPagoAccountService,
  ) {}

  async reconcile(now: Date = new Date()): Promise<ReconciliationSummary> {
    const summary: ReconciliationSummary = {
      checked: 0,
      issues: 0,
      filled: 0,
      resolved: 0,
      skipped: 0,
      failed: 0,
    };
    // Sin credenciales (CI, local) no hay contra qué conciliar.
    if (!this.mercadopago.isConfigured()) return summary;

    for (const payment of await this.findDue(now)) {
      const mpPaymentId = payment.mercadopago_payment_id;
      if (!mpPaymentId) continue;
      try {
        const token = await this.tokenFor(payment, now);
        const reported = await this.mercadopago.getPayment(
          mpPaymentId,
          ...tokenArg(token),
        );
        const { discrepancies, fill } = comparePayment(payment, reported);
        const changes = planIssueChanges(
          payment.reconciliation_issues,
          discrepancies,
        );
        const result = await this.apply(payment.id, fill, changes, now);
        summary.checked += 1;
        summary.issues += result.created;
        summary.resolved += result.resolved;
        if (result.filled) summary.filled += 1;
      } catch (err) {
        if (err instanceof UnusableAccountError) {
          summary.skipped += 1;
          this.logger.warn(err.message);
          Sentry.captureMessage(err.message, {
            level: 'warning',
            tags: { area: 'pagos', feature: 'eng254' },
            extra: { paymentId: payment.id },
          });
          continue;
        }
        summary.failed += 1;
        this.logger.error(
          `No se pudo conciliar el pago ${payment.id} (MercadoPago ${mpPaymentId}): ${String(err)}`,
        );
        Sentry.captureException(err, {
          tags: {
            area: 'pagos',
            feature: 'eng254',
            operation: 'reconcile_payment',
          },
          extra: {
            paymentId: payment.id,
            mpPaymentId,
          },
        });
      }
    }
    return summary;
  }

  /** `GET /admin/reconciliation-issues`: las abiertas, las más nuevas primero. */
  async listOpen(): Promise<ReconciliationIssueView[]> {
    const rows = await this.prisma.paymentReconciliationIssue.findMany({
      where: { resolved_at: null },
      orderBy: [{ detected_at: 'desc' }, { id: 'asc' }],
      take: 500,
      select: {
        id: true,
        field: true,
        expected: true,
        actual: true,
        detected_at: true,
        payment: {
          select: {
            id: true,
            mercadopago_payment_id: true,
            model: true,
            appointment: {
              select: {
                id: true,
                scheduled_at: true,
                professional: {
                  select: {
                    profile_id: true,
                    first_name: true,
                    last_name: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      field: r.field as ReconciliationField,
      expected: r.expected,
      actual: r.actual,
      detectedAt: r.detected_at.toISOString(),
      payment: {
        id: r.payment.id,
        mercadopagoPaymentId: r.payment.mercadopago_payment_id,
        model: r.payment.model,
      },
      appointment: {
        id: r.payment.appointment.id,
        scheduledAt: r.payment.appointment.scheduled_at.toISOString(),
      },
      professional: {
        id: r.payment.appointment.professional.profile_id,
        firstName: r.payment.appointment.professional.first_name,
        lastName: r.payment.appointment.professional.last_name,
      },
    }));
  }

  /**
   * Los pagos a conciliar: los creados o confirmados el día anterior (hora de
   * Argentina), los aprobados con el desglose incompleto en los últimos 30
   * días y los que tienen una diferencia abierta, para cerrarla si desapareció.
   */
  private findDue(now: Date): Promise<DuePayment[]> {
    const { from, to } = previousArgentinaDay(now);
    const incompleteSince = new Date(
      now.getTime() - INCOMPLETE_LOOKBACK_DAYS * 86_400_000,
    );
    return this.prisma.payment.findMany({
      where: {
        mercadopago_payment_id: { not: null },
        OR: [
          { confirmed_at: { gte: from, lt: to } },
          { created_at: { gte: from, lt: to } },
          {
            status: 'APROBADO',
            confirmed_at: { gte: incompleteSince },
            OR: [
              { mercadopago_fee: null },
              { money_release_date: null },
              { collector_id: null },
            ],
          },
          { reconciliation_issues: { some: { resolved_at: null } } },
        ],
      },
      select: DUE_PAYMENT_SELECT,
      orderBy: { created_at: 'asc' },
      take: MAX_PAYMENTS_PER_RUN,
    });
  }

  /**
   * El token con el que se consulta el pago: el de la plataforma si es
   * centralizado, el del profesional si es con split (con el de la plataforma
   * MercadoPago no lo encuentra).
   */
  private async tokenFor(
    payment: DuePayment,
    now: Date,
  ): Promise<string | undefined> {
    if (payment.model !== 'SPLIT') return undefined;
    const professionalId = payment.appointment.professional_id;
    const token = await this.accounts.getAccessToken(professionalId, now);
    if (!token) {
      throw new UnusableAccountError(
        `Conciliación: el profesional ${professionalId} no tiene una cuenta de MercadoPago que sirva para consultar el pago ${payment.id}.`,
      );
    }
    return token;
  }

  private async apply(
    paymentId: string,
    fill: BreakdownFill,
    changes: IssueChanges,
    now: Date,
  ): Promise<{ created: number; resolved: number; filled: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      let filled = false;
      if (Object.keys(fill).length > 0) {
        // Solo completa lo que sigue vacío: si el webhook lo escribió entre la
        // lectura y acá, no se pisa (y la corrida siguiente lo compara).
        const { count } = await tx.payment.updateMany({
          where: {
            id: paymentId,
            ...(fill.mercadopago_fee && { mercadopago_fee: null }),
            ...(fill.money_release_date && { money_release_date: null }),
            ...(fill.collector_id && { collector_id: null }),
            ...(fill.net_amount && { net_amount: null }),
          },
          data: fill,
        });
        filled = count > 0;
      }

      let created = 0;
      if (changes.create.length > 0) {
        ({ count: created } = await tx.paymentReconciliationIssue.createMany({
          data: changes.create.map((d) => ({
            payment_id: paymentId,
            field: d.field,
            expected: d.expected,
            actual: d.actual,
            detected_at: now,
          })),
          // Red de seguridad contra dos corridas cruzadas: el índice único
          // parcial de las abiertas rechaza el duplicado y acá se ignora.
          skipDuplicates: true,
        }));
      }

      for (const u of changes.update) {
        await tx.paymentReconciliationIssue.updateMany({
          where: { id: u.id, resolved_at: null },
          data: { expected: u.expected, actual: u.actual },
        });
      }

      let resolved = 0;
      if (changes.resolve.length > 0) {
        ({ count: resolved } = await tx.paymentReconciliationIssue.updateMany({
          where: { id: { in: changes.resolve }, resolved_at: null },
          data: { resolved_at: now },
        }));
      }
      return { created, resolved, filled };
    });
  }
}
