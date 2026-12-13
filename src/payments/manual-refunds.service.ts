import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PatientNoticesService } from '../notifications/patient-notices.service';
import { PrismaService } from '../prisma/prisma.service';
import { DUPLICATE_REASON_PREFIX } from './cancellation-refund.service';
import {
  MercadoPagoAccountService,
  NoPaymentAccountError,
} from './mercadopago-account.service';
import { MercadoPagoService, tokenArg } from './mercadopago.service';

export const MANUAL_REFUND_AUDIT_ACTION = 'REFUND_RETURNED_MANUALLY';

/** MercadoPago acreditó tarde un reembolso que había quedado RECHAZADO. */
export const LATE_REFUND_AUDIT_ACTION = 'REFUND_APPROVED_LATE';

/**
 * Cómo se verificó, antes de marcarlo, que no había que esperar a MercadoPago:
 * - `MERCADOPAGO`: se consultó el reembolso y el pago;
 * - `SIN_PAGO_EN_MERCADOPAGO`: nunca pasó por MercadoPago, no hay nada que
 *   consultar;
 * - `CONFIRMADO_CON_EL_PACIENTE`: sin la cuenta del profesional no se puede
 *   consultar el pago, así que no se sabe si el paciente lo reclamó a su banco.
 *   El administrador confirmó con el paciente que no lo hizo;
 * - `VERIFICADO_EN_MERCADOPAGO`: el reembolso ya se había pedido y no se puede
 *   consultar. El administrador lo verificó por fuera (el profesional, desde su
 *   cuenta) y figura rechazado o cancelado.
 */
export type ManualRefundCheck =
  | 'MERCADOPAGO'
  | 'SIN_PAGO_EN_MERCADOPAGO'
  | 'CONFIRMADO_CON_EL_PACIENTE'
  | 'VERIFICADO_EN_MERCADOPAGO';

/** Estados finales de un reembolso de MercadoPago que no devolvió nada. */
const MP_FAILED_REFUND = ['rejected', 'cancelled'];

/**
 * Los que todavía hay que devolver a mano. El estado del pago va por lista
 * blanca: solo uno que sigue cobrado (`APROBADO`). Cualquier otro —devuelto
 * entero, o un contracargo (ENG-260), en el que el banco ya le devolvió la plata
 * al paciente— queda afuera, sin tener que conocer cada estado nuevo.
 *
 * El reembolso de un pago duplicado (ENG-144) es de otro pago de MercadoPago y
 * va colgado del pago bueno: el estado de ese no dice nada del duplicado.
 */
const PENDING_WHERE = {
  status: 'RECHAZADO',
  manual_returned_at: null,
  OR: [
    { payment: { status: 'APROBADO' } },
    { reason: { startsWith: DUPLICATE_REASON_PREFIX } },
  ],
} satisfies Prisma.RefundWhereInput;

export interface ManualRefundView {
  id: string;
  amount: number;
  /** Por qué no lo pudo devolver MercadoPago (`refunds.last_error`). */
  reason: string | null;
  rejectedAt: string | null;
  paymentModel: 'CENTRALIZADO' | 'SPLIT';
  appointment: { id: string; scheduledAt: string };
  /** Para pedirle el CBU o alias y avisarle (ENG-261). */
  patient: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string | null;
  };
  professional: { id: string; firstName: string; lastName: string };
  /** Si quedó una deuda del profesional por este reembolso (ENG-256). */
  debtId: string | null;
  /**
   * El reembolso ya se había pedido en MercadoPago (quedó `in_process` y se
   * dio por perdido a las 48 h): lo puede acreditar igual. Antes de transferir,
   * hay que buscarlo en MercadoPago. `null` si nunca se llegó a pedir.
   */
  mercadopagoRefundId: string | null;
  /**
   * Qué tiene que confirmar el administrador porque no se puede consultar
   * MercadoPago (el profesional ya no tiene la cuenta vinculada):
   * `CONFIRMADO_CON_EL_PACIENTE` si el reembolso nunca se pidió, o
   * `VERIFICADO_EN_MERCADOPAGO` si ya se había pedido. `null` si se consulta
   * MercadoPago antes de marcarlo.
   */
  manualCheck: Extract<
    ManualRefundCheck,
    'CONFIRMADO_CON_EL_PACIENTE' | 'VERIFICADO_EN_MERCADOPAGO'
  > | null;
  returnedAt: string | null;
  returnNote: string | null;
}

const SELECT = {
  id: true,
  amount: true,
  last_error: true,
  processed_at: true,
  manual_returned_at: true,
  manual_return_note: true,
  mercadopago_refund_id: true,
  debt: { select: { id: true } },
  payment: {
    select: {
      model: true,
      mercadopago_payment_id: true,
      appointment: {
        select: {
          id: true,
          scheduled_at: true,
          patient: {
            select: {
              profile_id: true,
              first_name: true,
              last_name: true,
              phone: true,
              profile: { select: { email: true } },
            },
          },
          professional: {
            select: {
              profile_id: true,
              first_name: true,
              last_name: true,
              payment_account: {
                select: { status: true, access_token_enc: true },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.RefundSelect;

type Row = Prisma.RefundGetPayload<{ select: typeof SELECT }>;

/** Lo que hace falta para decidir si se puede marcar como devuelto. */
const CHECK_SELECT = {
  id: true,
  status: true,
  amount: true,
  reason: true,
  manual_returned_at: true,
  mercadopago_refund_id: true,
  payment: {
    select: {
      id: true,
      status: true,
      mercadopago_payment_id: true,
      appointment_id: true,
    },
  },
} satisfies Prisma.RefundSelect;

type CheckRow = Prisma.RefundGetPayload<{ select: typeof CHECK_SELECT }>;

/**
 * ENG-261. Un reembolso `RECHAZADO` es uno que MercadoPago no pudo devolver: con
 * split, casi siempre porque se perdió el acceso a la cuenta del profesional
 * (ENG-256). Alguien de MediConnect se lo devuelve al paciente por fuera y lo
 * registra acá, para que la lista muestre solo los que faltan.
 */
@Injectable()
export class ManualRefundsService {
  private readonly logger = new Logger(ManualRefundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mercadoPago: MercadoPagoService,
    private readonly accounts: MercadoPagoAccountService,
    private readonly notices: PatientNoticesService,
  ) {}

  /** Los que faltan devolver, los más viejos primero. */
  async listPending(): Promise<ManualRefundView[]> {
    const rows = await this.prisma.refund.findMany({
      where: PENDING_WHERE,
      select: SELECT,
      orderBy: { processed_at: 'asc' },
    });
    return rows.map(toView);
  }

  /**
   * Registra que se le devolvió al paciente por fuera. Antes consulta
   * MercadoPago: si el reembolso o el pago ya no están para devolver (se
   * acreditó tarde, sigue en proceso, hubo un contracargo), no lo marca.
   */
  async markReturned(
    adminId: string,
    refundId: string,
    note: string,
    /**
     * El administrador confirmó por fuera lo que no se puede consultar en
     * MercadoPago (ver `manualCheck` en la vista). Sin esto, en ese caso, 409.
     */
    verifiedWithoutMercadoPago = false,
    now: Date = new Date(),
  ): Promise<ManualRefundView> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      select: CHECK_SELECT,
    });
    if (!refund) throw new NotFoundException('No encontramos ese reembolso.');
    if (refund.status !== 'RECHAZADO') {
      throw new ConflictException(
        'Ese reembolso no está pendiente de devolución a mano.',
      );
    }
    if (refund.manual_returned_at) {
      throw new ConflictException(
        'Ese reembolso ya está marcado como devuelto.',
      );
    }
    if (!isPendingToReturn(refund)) {
      throw new ConflictException(
        'El pago de ese reembolso ya no está cobrado (se devolvió entero o hubo un contracargo): no hay que devolverlo a mano.',
      );
    }

    const check = await this.assertNotReturnedByMercadoPago(
      refund,
      verifiedWithoutMercadoPago,
      now,
    );

    await this.prisma.$transaction(async (tx) => {
      // Condicional: dos administradores a la vez no lo marcan dos veces, y si
      // el pago cambió de estado en el medio tampoco.
      const { count } = await tx.refund.updateMany({
        where: { id: refundId, ...PENDING_WHERE },
        data: {
          manual_returned_at: now,
          manual_returned_by: adminId,
          manual_return_note: note,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          'Ese reembolso ya está marcado como devuelto o ya no hay que devolverlo.',
        );
      }
      await tx.auditLog.create({
        data: {
          actor_id: adminId,
          action: MANUAL_REFUND_AUDIT_ACTION,
          resource_type: 'refunds',
          resource_id: refundId,
          metadata: { amount: refund.amount.toString(), note, check },
        },
      });
    });

    // Después del commit. Nunca tira.
    await this.notices.refundUpdated(
      refund.payment.appointment_id,
      {
        refundId,
        amount: refund.amount.toNumber(),
        status: 'PROCESADO',
        returnedManually: true,
      },
      now,
    );

    const row = await this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      select: SELECT,
    });
    return toView(row);
  }

  /**
   * Un RECHAZADO nuestro no siempre es final en MercadoPago: el job de
   * reintentos lo da por perdido a las 48 h aunque siga `in_process`. Si
   * MercadoPago lo acredita después y además se devolvió a mano, el paciente
   * cobra dos veces. Tira 409 si no se puede devolver a mano, o 503 si
   * MercadoPago no contesta.
   */
  private async assertNotReturnedByMercadoPago(
    refund: CheckRow,
    verifiedWithoutMercadoPago: boolean,
    now: Date,
  ): Promise<ManualRefundCheck> {
    const mpPaymentId = mpPaymentIdOf(refund);
    // Nunca pasó por MercadoPago: no hay nada que se pueda acreditar solo.
    if (!mpPaymentId) return 'SIN_PAGO_EN_MERCADOPAGO';

    let token: string | undefined;
    try {
      token = await this.accounts.tokenForPayment(refund.payment.id);
    } catch (err) {
      if (err instanceof NoPaymentAccountError) {
        // ENG-256: sin la cuenta del profesional no se puede consultar nada:
        // ni si el paciente reclamó el pago a su banco (el aviso de contracargo
        // tampoco se puede procesar) ni, si ya se había pedido, el reembolso.
        // Lo confirma el administrador por fuera, y queda en la auditoría.
        if (!refund.mercadopago_refund_id) {
          if (verifiedWithoutMercadoPago) return 'CONFIRMADO_CON_EL_PACIENTE';
          throw new ConflictException(
            'No podemos consultar este pago en MercadoPago porque el profesional no tiene la cuenta vinculada, así que no sabemos si el paciente lo reclamó a su banco. Antes de devolverlo, confirmá con el paciente que no hizo el reclamo.',
          );
        }
        if (verifiedWithoutMercadoPago) return 'VERIFICADO_EN_MERCADOPAGO';
        throw new ConflictException(
          `Este reembolso ya se había pedido en MercadoPago (${refund.mercadopago_refund_id}) y no lo podemos consultar porque el profesional no tiene la cuenta vinculada. Puede acreditarse igual: no lo devuelvas a mano hasta confirmar, con el profesional desde su cuenta de MercadoPago, que figura rechazado o cancelado.`,
        );
      }
      throw unavailable(err);
    }

    try {
      const remote = await this.remoteRefund(refund, mpPaymentId, token);
      if (remote && !MP_FAILED_REFUND.includes(remote.status)) {
        if (remote.status === 'approved') {
          await this.syncApproved(refund, remote.id, now);
          throw new ConflictException(
            'MercadoPago ya le devolvió este reembolso al paciente: lo marcamos como acreditado y no hay que devolverlo a mano.',
          );
        }
        throw new ConflictException(
          `MercadoPago todavía tiene este reembolso en proceso (${remote.id}, estado "${remote.status}"). Esperá a que lo resuelva: si lo aprueba, no hay que devolverlo a mano.`,
        );
      }

      const payment = await this.mercadoPago.getPayment(
        mpPaymentId,
        ...tokenArg(token),
      );
      if (payment.status !== 'approved') {
        throw new ConflictException(
          `En MercadoPago el pago figura como "${payment.status}" (por ejemplo, devuelto o en contracargo): no lo devuelvas a mano.`,
        );
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw unavailable(err);
    }
    return 'MERCADOPAGO';
  }

  /**
   * El reembolso de MercadoPago que corresponde a esta fila: el que se guardó,
   * o uno del mismo monto que ninguna otra fila tiene (se pidió y la respuesta
   * se perdió). `null` si MercadoPago no tiene ninguno.
   */
  private async remoteRefund(
    refund: CheckRow,
    mpPaymentId: string,
    token: string | undefined,
  ): Promise<{ id: string; status: string } | null> {
    if (refund.mercadopago_refund_id) {
      return this.mercadoPago.getRefund(
        mpPaymentId,
        refund.mercadopago_refund_id,
        ...tokenArg(token),
      );
    }
    const remote = (
      await this.mercadoPago.listRefunds(mpPaymentId, ...tokenArg(token))
    ).filter((r) => new Prisma.Decimal(r.amount).equals(refund.amount));
    if (remote.length === 0) return null;
    const linked = await this.prisma.refund.findMany({
      where: {
        mercadopago_refund_id: { in: remote.map((r) => r.id) },
        id: { not: refund.id },
      },
      select: { mercadopago_refund_id: true },
    });
    const taken = new Set(linked.map((r) => r.mercadopago_refund_id));
    const free = remote.filter((r) => !taken.has(r.id));
    // Si hay uno vivo, ese manda; si no, cualquiera de los fallidos.
    return (
      free.find((r) => !MP_FAILED_REFUND.includes(r.status)) ?? free[0] ?? null
    );
  }

  /**
   * MercadoPago acreditó tarde un reembolso que teníamos RECHAZADO: pasa a
   * PROCESADO y, si con split le había quedado deuda al profesional (ENG-210),
   * se cancela, porque la plata salió de su cuenta. Lo que ya se le había
   * descontado de esa deuda queda en la auditoría para devolvérselo a mano.
   */
  private async syncApproved(
    refund: CheckRow,
    mpRefundId: string,
    now: Date,
  ): Promise<void> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.refund.updateMany({
        where: { id: refund.id, status: 'RECHAZADO', manual_returned_at: null },
        data: {
          status: 'PROCESADO',
          mercadopago_refund_id: mpRefundId,
          processed_at: now,
          last_error: null,
        },
      });
      if (count === 0) return false;

      const debt = await tx.professionalDebt.findUnique({
        where: { refund_id: refund.id },
        select: { id: true, status: true, amount: true, balance: true },
      });
      if (debt?.status === 'ABIERTA') {
        await tx.professionalDebt.updateMany({
          where: { id: debt.id, status: 'ABIERTA' },
          data: { balance: 0, status: 'SALDADA', settled_at: now },
        });
      }
      await tx.auditLog.create({
        data: {
          actor_id: null,
          action: LATE_REFUND_AUDIT_ACTION,
          resource_type: 'refunds',
          resource_id: refund.id,
          metadata: {
            amount: refund.amount.toString(),
            mercadopagoRefundId: mpRefundId,
            debtId: debt?.id ?? null,
            // Lo que ya se le descontó al profesional por esa deuda.
            debtRecovered: debt
              ? debt.amount.minus(debt.balance).toString()
              : null,
          },
        },
      });
      return true;
    });
    if (!changed) return;

    this.logger.warn(
      `REFUND_APPROVED_LATE: MercadoPago acreditó el refund ${refund.id} (${mpRefundId}) que estaba RECHAZADO.`,
    );
    await this.notices.refundUpdated(
      refund.payment.appointment_id,
      {
        refundId: refund.id,
        amount: refund.amount.toNumber(),
        status: 'PROCESADO',
      },
      now,
    );
  }
}

/** El mismo criterio que {@link PENDING_WHERE}, sobre una fila ya leída. */
function isPendingToReturn(refund: CheckRow): boolean {
  return (
    refund.payment.status === 'APROBADO' ||
    (refund.reason?.startsWith(DUPLICATE_REASON_PREFIX) ?? false)
  );
}

/**
 * El pago de MercadoPago que se devuelve: el del turno o, para un duplicado,
 * el que va en el motivo (`PAGO_DUPLICADO:<id>`, quizá con ` | <motivo>`).
 */
function mpPaymentIdOf(refund: CheckRow): string | null {
  if (refund.reason?.startsWith(DUPLICATE_REASON_PREFIX)) {
    const id = refund.reason
      .slice(DUPLICATE_REASON_PREFIX.length)
      .split(' | ')[0]
      .trim();
    return id || null;
  }
  return refund.payment.mercadopago_payment_id;
}

function unavailable(err: unknown): ServiceUnavailableException {
  return new ServiceUnavailableException(
    `No pudimos consultar MercadoPago (${err instanceof Error ? err.message : String(err)}). Probá de nuevo en unos minutos.`,
  );
}

function toView(row: Row): ManualRefundView {
  const { appointment } = row.payment;
  return {
    id: row.id,
    amount: row.amount.toNumber(),
    reason: row.last_error,
    rejectedAt: row.processed_at?.toISOString() ?? null,
    paymentModel: row.payment.model,
    appointment: {
      id: appointment.id,
      scheduledAt: appointment.scheduled_at.toISOString(),
    },
    patient: {
      id: appointment.patient.profile_id,
      firstName: appointment.patient.first_name,
      lastName: appointment.patient.last_name,
      email: appointment.patient.profile.email,
      phone: appointment.patient.phone,
    },
    professional: {
      id: appointment.professional.profile_id,
      firstName: appointment.professional.first_name,
      lastName: appointment.professional.last_name,
    },
    debtId: row.debt?.id ?? null,
    mercadopagoRefundId: row.mercadopago_refund_id,
    manualCheck: manualCheckOf(row),
    returnedAt: row.manual_returned_at?.toISOString() ?? null,
    returnNote: row.manual_return_note,
  };
}

/**
 * Lo mismo que decide `tokenForPayment`: un pago con split solo se puede
 * consultar con el token del profesional, y sin cuenta (o revocada) no hay.
 */
function manualCheckOf(row: Row): ManualRefundView['manualCheck'] {
  if (row.payment.model !== 'SPLIT' || !row.payment.mercadopago_payment_id) {
    return null;
  }
  const account = row.payment.appointment.professional.payment_account;
  const usable =
    !!account?.access_token_enc &&
    (account.status === 'VINCULADA' || account.status === 'ERROR');
  if (usable) return null;
  return row.mercadopago_refund_id
    ? 'VERIFICADO_EN_MERCADOPAGO'
    : 'CONFIRMADO_CON_EL_PACIENTE';
}
