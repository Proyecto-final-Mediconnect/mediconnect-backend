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
 * Pagos que se leen de la base por vez. No es un tope: se pagina por `id` hasta
 * recorrer todos los candidatos.
 */
const PAGE_SIZE = 100;

/** Hasta cuántos días atrás se sigue intentando completar un desglose. */
const INCOMPLETE_LOOKBACK_DAYS = 30;

/**
 * Hasta cuántos días atrás se vuelve a mirar un pago `PENDIENTE` con id de
 * MercadoPago: si se perdió el webhook de "aprobado" (o de "rechazado"), la
 * diferencia de estado aparece acá. Un pago en efectivo o en revisión puede
 * tardar unos días en resolverse en MercadoPago; pasada una semana ya no se
 * espera que cambie.
 */
const PENDING_LOOKBACK_DAYS = 7;

/**
 * Fallos de MercadoPago seguidos que cortan la corrida. Si MercadoPago está
 * caído o limita (429), seguir pidiendo no sirve: se corta con error para que
 * el runner la marque `ERROR` y no quede un "OK" con todo fallado.
 */
const MAX_CONSECUTIVE_FAILURES = 5;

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
  marketplace_fee: true,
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

/** MercadoPago falló demasiadas veces seguidas: se corta la corrida. */
export class ReconciliationAbortedError extends Error {}

type PaymentOutcome = 'checked' | 'skipped' | 'failed';

/**
 * ENG-254 — Conciliación diaria de los pagos con MercadoPago.
 *
 * La dispara `pg_cron` (job `reconcile-payments`). Vuelve a pedirle a
 * MercadoPago, primero, todos los pagos del día anterior y, después, los
 * pendientes recientes, los que tienen el desglose incompleto y los que tienen
 * una diferencia abierta, y registra cada diferencia en
 * `payment_reconciliation_issues`. Lo que todavía no teníamos del
 * desglose (costo de MercadoPago, fecha de liberación, cuenta que cobró) se
 * completa sin generar diferencia; el monto cobrado no se toca nunca.
 *
 * Idempotente: una diferencia abierta no se vuelve a crear (índice único
 * parcial sobre `(payment_id, field)` y `skipDuplicates`). Un pago que falla no
 * corta la corrida: queda en Sentry y se sigue con los demás, salvo que fallen
 * {@link MAX_CONSECUTIVE_FAILURES} seguidos (MercadoPago caído o limitando):
 * ahí la corrida termina con error.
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

    // Primero el día anterior, entero: es lo que al día siguiente sale de la
    // ventana. Después lo que sigue pendiente de días anteriores. Un pago que
    // entra en las dos tandas se consulta una sola vez.
    const seen = new Set<string>();
    let consecutiveFailures = 0;
    for (const where of this.candidateGroups(now)) {
      for await (const page of this.pages(where)) {
        for (const payment of page) {
          if (seen.has(payment.id)) continue;
          seen.add(payment.id);
          const outcome = await this.reconcileOne(payment, now, summary);
          summary[outcome] += 1;
          if (outcome === 'checked') consecutiveFailures = 0;
          if (outcome !== 'failed') continue;
          consecutiveFailures += 1;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            throw new ReconciliationAbortedError(
              `Conciliación cortada: MercadoPago falló ${consecutiveFailures} veces seguidas. ` +
                `Hasta acá: ${JSON.stringify(summary)}.`,
            );
          }
        }
      }
    }
    return summary;
  }

  /** Concilia un pago. Nunca tira: el resultado dice cómo le fue. */
  private async reconcileOne(
    payment: DuePayment,
    now: Date,
    summary: ReconciliationSummary,
  ): Promise<PaymentOutcome> {
    const mpPaymentId = payment.mercadopago_payment_id;
    if (!mpPaymentId) return 'skipped';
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
      summary.issues += result.created;
      summary.resolved += result.resolved;
      if (result.filled) summary.filled += 1;
      return 'checked';
    } catch (err) {
      if (err instanceof UnusableAccountError) {
        this.logger.warn(err.message);
        Sentry.captureMessage(err.message, {
          level: 'warning',
          tags: { area: 'pagos', feature: 'eng254' },
          extra: { paymentId: payment.id },
        });
        return 'skipped';
      }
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
      return 'failed';
    }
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
   * Los pagos a conciliar, en dos tandas:
   *
   * 1. Los creados o confirmados el día anterior (hora de Argentina), todos.
   * 2. Los `PENDIENTE` de los últimos {@link PENDING_LOOKBACK_DAYS} días (un
   *    webhook perdido), los aprobados con el desglose incompleto de los
   *    últimos {@link INCOMPLETE_LOOKBACK_DAYS} y los que tienen una
   *    diferencia abierta, para cerrarla si desapareció.
   *
   * Sin id de MercadoPago no hay qué consultar.
   */
  private candidateGroups(now: Date): Prisma.PaymentWhereInput[] {
    const { from, to } = previousArgentinaDay(now);
    const daysAgo = (days: number) =>
      new Date(now.getTime() - days * 86_400_000);
    return [
      {
        OR: [
          { confirmed_at: { gte: from, lt: to } },
          { created_at: { gte: from, lt: to } },
        ],
      },
      {
        OR: [
          {
            status: 'PENDIENTE',
            created_at: { gte: daysAgo(PENDING_LOOKBACK_DAYS) },
          },
          {
            status: 'APROBADO',
            confirmed_at: { gte: daysAgo(INCOMPLETE_LOOKBACK_DAYS) },
            OR: [
              { mercadopago_fee: null },
              { money_release_date: null },
              { collector_id: null },
            ],
          },
          { reconciliation_issues: { some: { resolved_at: null } } },
        ],
      },
    ];
  }

  /**
   * Recorre los pagos que cumplen `where` de a {@link PAGE_SIZE}, por `id`
   * (keyset): completar el desglose de un pago no corre a los demás de página.
   */
  private async *pages(
    where: Prisma.PaymentWhereInput,
  ): AsyncGenerator<DuePayment[]> {
    let after: string | null = null;
    for (;;) {
      const page: DuePayment[] = await this.prisma.payment.findMany({
        where: {
          AND: [
            { mercadopago_payment_id: { not: null } },
            where,
            ...(after ? [{ id: { gt: after } }] : []),
          ],
        },
        select: DUE_PAYMENT_SELECT,
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      if (page.length > 0) yield page;
      if (page.length < PAGE_SIZE) return;
      after = page[page.length - 1].id;
    }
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
    // Lo más común: el pago coincide y no hay nada que escribir.
    if (
      Object.keys(fill).length === 0 &&
      changes.create.length === 0 &&
      changes.update.length === 0 &&
      changes.resolve.length === 0
    ) {
      return { created: 0, resolved: 0, filled: false };
    }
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
