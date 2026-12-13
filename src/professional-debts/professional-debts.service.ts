import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Prisma } from '../../generated/prisma/client';
import { CommissionService } from '../commission/commission.service';
import { ProfessionalAccountNoticesService } from '../notifications/professional-account-notices.service';
import { PrismaService } from '../prisma/prisma.service';
import { allocateRecovery, debtForRefund, recoveryCap } from './debt-rules';

const DAY_MS = 24 * 60 * 60 * 1000;
const PRISMA_UNIQUE_VIOLATION = 'P2002';

/** Acciones de `audit_logs` de las deudas. */
export const DEBT_AUDIT_ACTIONS = {
  registered: 'PROFESSIONAL_DEBT_REGISTERED',
  settledManually: 'PROFESSIONAL_DEBT_SETTLED_MANUALLY',
  /** ENG-260: se cancela porque el pago terminó en contracargo. */
  cancelledByChargeback: 'PROFESSIONAL_DEBT_CANCELLED_CHARGEBACK',
} as const;

export interface DebtRecoveryView {
  id: string;
  source: 'COBRO' | 'PAGO_MANUAL';
  amount: number;
  createdAt: string;
  paymentId: string | null;
  note: string | null;
}

export interface DebtView {
  id: string;
  amount: number;
  balance: number;
  status: 'ABIERTA' | 'SALDADA';
  createdAt: string;
  delistAt: string;
  settledAt: string | null;
  /** Abierta y con la fecha de baja ya pasada: el profesional no se lista. */
  overdue: boolean;
  recoveries: DebtRecoveryView[];
}

/** Lo que ve el profesional (`GET /professionals/me/debts`). */
export interface MyDebtsView {
  /** Suma de los saldos abiertos. */
  totalBalance: number;
  /** La fecha de baja más próxima de una deuda abierta; `null` sin deudas abiertas. */
  nextDelistAt: string | null;
  /** Si hoy está fuera del catálogo por una deuda vencida. */
  delisted: boolean;
  /** Hasta qué % de cada cobro se descuenta. */
  recoveryCapPercent: number;
  debts: DebtView[];
}

/** Una fila del listado del administrador. */
export interface AdminDebtView extends DebtView {
  professional: { id: string; firstName: string; lastName: string };
}

const DEBT_SELECT = {
  id: true,
  amount: true,
  balance: true,
  status: true,
  created_at: true,
  delist_at: true,
  settled_at: true,
  recoveries: {
    select: {
      id: true,
      source: true,
      amount: true,
      created_at: true,
      payment_id: true,
      note: true,
    },
    orderBy: { created_at: 'asc' },
  },
} satisfies Prisma.ProfessionalDebtSelect;

type DebtRow = Prisma.ProfessionalDebtGetPayload<{
  select: typeof DEBT_SELECT;
}>;

/**
 * ENG-210 — Deudas del profesional con la plataforma (ADR-019 §5).
 *
 * 1. Un reembolso de un pago `SPLIT` que MercadoPago no pudo hacer en 48 h
 *    (ENG-205) queda RECHAZADO y soporte le paga al paciente. La parte del
 *    profesional se registra como deuda ({@link registerFromRefund}).
 * 2. Se recupera sumándola al `marketplace_fee` de sus próximos cobros, con
 *    tope de `debt_recovery_cap_percent` por cobro: se planifica al crear el
 *    link de pago ({@link planRecovery}) y se aplica cuando el pago se acredita
 *    ({@link applyRecovery}). El paciente paga lo mismo.
 * 3. O la salda por fuera y el administrador lo registra ({@link settleManually}).
 * 4. Si a la `delist_at` sigue abierta, sale del catálogo hasta saldarla
 *    (`withoutOverdueDebt`).
 */
@Injectable()
export class ProfessionalDebtsService {
  private readonly logger = new Logger(ProfessionalDebtsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commission: CommissionService,
    private readonly notices: ProfessionalAccountNoticesService,
  ) {}

  /**
   * Registra la deuda por un reembolso que la plataforma cubrió. Solo para
   * pagos `SPLIT`: en uno `CENTRALIZADO` el dinero estaba en la cuenta de la
   * plataforma, así que el reembolso fallido no es culpa del profesional.
   *
   * Idempotente (una deuda por reembolso) y **nunca tira**: la llama el job de
   * reembolsos, que no puede cortarse por esto. Devuelve la deuda nueva, o
   * `null` si no correspondía o ya existía.
   */
  async registerFromRefund(
    refundId: string,
    now: Date = new Date(),
  ): Promise<{ id: string } | null> {
    try {
      const refund = await this.prisma.refund.findUnique({
        where: { id: refundId },
        select: {
          amount: true,
          status: true,
          payment: {
            select: {
              model: true,
              status: true,
              commission_percent: true,
              appointment: { select: { professional_id: true } },
            },
          },
        },
      });
      if (
        !refund ||
        refund.status !== 'RECHAZADO' ||
        refund.payment.model !== 'SPLIT' ||
        // ENG-260: con un contracargo MercadoPago ya le retuvo el monto al
        // profesional y el banco le devolvió al paciente: no hay nada que deba.
        refund.payment.status === 'CONTRACARGO'
      ) {
        return null;
      }

      const amount = debtForRefund(
        refund.amount,
        refund.payment.commission_percent,
      );
      if (amount.lte(0)) return null;

      const settings = await this.commission.settings();
      const professionalId = refund.payment.appointment.professional_id;
      const delistAt = new Date(
        now.getTime() + settings.debtDelistDays * DAY_MS,
      );

      const debt = await this.prisma.$transaction(async (tx) => {
        const created = await tx.professionalDebt.create({
          data: {
            professional_id: professionalId,
            refund_id: refundId,
            amount,
            balance: amount,
            delist_at: delistAt,
            created_at: now,
          },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            actor_id: null,
            action: DEBT_AUDIT_ACTIONS.registered,
            resource_type: 'professional_debts',
            resource_id: created.id,
            metadata: {
              refundId,
              professionalId,
              amount: amount.toString(),
              delistAt: delistAt.toISOString(),
            },
          },
        });
        return created;
      });

      this.logger.warn(
        `PROFESSIONAL_DEBT_REGISTERED: deuda ${debt.id} de ${amount.toString()} por el refund ${refundId}`,
      );
      await this.notices.debtRegistered(professionalId, {
        id: debt.id,
        amount: amount.toNumber(),
        delistAt,
        recoveryCapPercent: settings.debtRecoveryCapPercent.toNumber(),
      });
      return debt;
    } catch (err) {
      if ((err as { code?: string }).code === PRISMA_UNIQUE_VIOLATION) {
        return null;
      }
      this.logger.error(
        `No se pudo registrar la deuda del refund ${refundId}: ${String(err)}`,
      );
      Sentry.captureException(err, {
        tags: { area: 'pagos', outcome: 'deuda-no-registrada' },
        extra: { refundId },
      });
      return null;
    }
  }

  /**
   * Cuánto se le descontaría de un cobro de `gross`: lo que debe, con tope de
   * `debt_recovery_cap_percent` del cobro. 0 sin deudas abiertas.
   */
  async planRecovery(
    professionalId: string,
    gross: Prisma.Decimal.Value,
  ): Promise<Prisma.Decimal> {
    const open = await this.prisma.professionalDebt.aggregate({
      where: { professional_id: professionalId, status: 'ABIERTA' },
      _sum: { balance: true },
    });
    const owed = open._sum.balance ?? new Prisma.Decimal(0);
    if (owed.lte(0)) return new Prisma.Decimal(0);

    const { debtRecoveryCapPercent } = await this.commission.settings();
    return Prisma.Decimal.min(owed, recoveryCap(gross, debtRecoveryCapPercent));
  }

  /**
   * Descuenta de las deudas abiertas, de la más vieja a la más nueva, hasta
   * `max`, y deja el rastro de cada parte. Corre dentro de la transacción que
   * acredita el pago: o se aplican las dos cosas, o ninguna.
   *
   * Cada deuda se actualiza solo si su saldo sigue siendo el que se leyó: si
   * otro cobro la tocó en el medio, esa parte se saltea en vez de descontar de
   * más. Devuelve cuánto se recuperó de verdad.
   */
  async applyRecovery(
    tx: Prisma.TransactionClient,
    params: {
      professionalId: string;
      paymentId: string;
      max: Prisma.Decimal.Value;
      now: Date;
    },
  ): Promise<Prisma.Decimal> {
    let applied = new Prisma.Decimal(0);
    if (new Prisma.Decimal(params.max).lte(0)) return applied;

    const open = await tx.professionalDebt.findMany({
      where: { professional_id: params.professionalId, status: 'ABIERTA' },
      select: { id: true, balance: true },
      orderBy: { created_at: 'asc' },
    });

    for (const part of allocateRecovery(open, params.max)) {
      const debt = open.find((d) => d.id === part.id)!;
      const balance = debt.balance.minus(part.amount);
      const settled = balance.lte(0);
      const { count } = await tx.professionalDebt.updateMany({
        where: { id: part.id, status: 'ABIERTA', balance: debt.balance },
        data: {
          balance,
          status: settled ? 'SALDADA' : 'ABIERTA',
          settled_at: settled ? params.now : null,
        },
      });
      if (count === 0) continue;

      await tx.professionalDebtRecovery.create({
        data: {
          debt_id: part.id,
          payment_id: params.paymentId,
          source: 'COBRO',
          amount: part.amount,
          created_at: params.now,
        },
      });
      applied = applied.plus(part.amount);
    }
    return applied;
  }

  /**
   * El profesional saldó la deuda por fuera (transferencia a la plataforma) y
   * el administrador lo registra. Salda el saldo entero.
   */
  async settleManually(
    adminId: string,
    debtId: string,
    note: string,
    now: Date = new Date(),
  ): Promise<DebtView> {
    await this.prisma.$transaction(async (tx) => {
      const debt = await tx.professionalDebt.findUnique({
        where: { id: debtId },
        select: { status: true, balance: true, professional_id: true },
      });
      if (!debt) throw new NotFoundException('No encontramos esa deuda.');
      if (debt.status === 'SALDADA') {
        throw new ConflictException('Esa deuda ya está saldada.');
      }

      const { count } = await tx.professionalDebt.updateMany({
        where: { id: debtId, status: 'ABIERTA', balance: debt.balance },
        data: { balance: 0, status: 'SALDADA', settled_at: now },
      });
      if (count === 0) {
        throw new ConflictException(
          'El saldo de esa deuda cambió recién. Volvé a cargar la pantalla.',
        );
      }

      await tx.professionalDebtRecovery.create({
        data: {
          debt_id: debtId,
          source: 'PAGO_MANUAL',
          amount: debt.balance,
          recorded_by: adminId,
          note,
          created_at: now,
        },
      });
      await tx.auditLog.create({
        data: {
          actor_id: adminId,
          action: DEBT_AUDIT_ACTIONS.settledManually,
          resource_type: 'professional_debts',
          resource_id: debtId,
          metadata: {
            professionalId: debt.professional_id,
            amount: debt.balance.toString(),
            note,
          },
        },
      });
    });

    const row = await this.prisma.professionalDebt.findUniqueOrThrow({
      where: { id: debtId },
      select: DEBT_SELECT,
    });
    return toDebtView(row, now);
  }

  /** Las deudas del profesional, abiertas primero, con cada recupero. */
  async listMine(
    professionalId: string,
    now: Date = new Date(),
  ): Promise<MyDebtsView> {
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: { profile_id: true },
    });
    if (!professional) {
      throw new ForbiddenException('Solo los profesionales tienen saldos.');
    }

    const [rows, settings] = await Promise.all([
      this.prisma.professionalDebt.findMany({
        where: { professional_id: professionalId },
        select: DEBT_SELECT,
        orderBy: [{ status: 'asc' }, { created_at: 'asc' }],
      }),
      this.commission.settings(),
    ]);
    const debts = rows.map((r) => toDebtView(r, now));
    const open = debts.filter((d) => d.status === 'ABIERTA');
    const nextDelistAt = open
      .map((d) => d.delistAt)
      .sort()
      .at(0);
    return {
      totalBalance: open
        .reduce((sum, d) => sum.plus(d.balance), new Prisma.Decimal(0))
        .toNumber(),
      nextDelistAt: nextDelistAt ?? null,
      delisted: open.some((d) => d.overdue),
      recoveryCapPercent: settings.debtRecoveryCapPercent.toNumber(),
      debts,
    };
  }

  /** Para el administrador: las deudas abiertas, las vencidas primero. */
  async listOpen(now: Date = new Date()): Promise<AdminDebtView[]> {
    const rows = await this.prisma.professionalDebt.findMany({
      where: { status: 'ABIERTA' },
      select: {
        ...DEBT_SELECT,
        professional: {
          select: { profile_id: true, first_name: true, last_name: true },
        },
      },
      orderBy: { delist_at: 'asc' },
    });
    return rows.map((r) => ({
      ...toDebtView(r, now),
      professional: {
        id: r.professional.profile_id,
        firstName: r.professional.first_name,
        lastName: r.professional.last_name,
      },
    }));
  }
}

function toDebtView(row: DebtRow, now: Date): DebtView {
  return {
    id: row.id,
    amount: row.amount.toNumber(),
    balance: row.balance.toNumber(),
    status: row.status,
    createdAt: row.created_at.toISOString(),
    delistAt: row.delist_at.toISOString(),
    settledAt: row.settled_at?.toISOString() ?? null,
    overdue: row.status === 'ABIERTA' && row.delist_at <= now,
    recoveries: row.recoveries.map((r) => ({
      id: r.id,
      source: r.source,
      amount: r.amount.toNumber(),
      createdAt: r.created_at.toISOString(),
      paymentId: r.payment_id,
      note: r.note,
    })),
  };
}
