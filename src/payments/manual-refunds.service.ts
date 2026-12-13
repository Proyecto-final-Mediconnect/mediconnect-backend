import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export const MANUAL_REFUND_AUDIT_ACTION = 'REFUND_RETURNED_MANUALLY';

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
  debt: { select: { id: true } },
  payment: {
    select: {
      model: true,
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
            select: { profile_id: true, first_name: true, last_name: true },
          },
        },
      },
    },
  },
} satisfies Prisma.RefundSelect;

type Row = Prisma.RefundGetPayload<{ select: typeof SELECT }>;

/**
 * ENG-261. Un reembolso `RECHAZADO` es uno que MercadoPago no pudo devolver: con
 * split, casi siempre porque se perdió el acceso a la cuenta del profesional
 * (ENG-256). Alguien de MediConnect se lo devuelve al paciente por fuera y lo
 * registra acá, para que la lista muestre solo los que faltan.
 */
@Injectable()
export class ManualRefundsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Los que faltan devolver, los más viejos primero. */
  async listPending(): Promise<ManualRefundView[]> {
    const rows = await this.prisma.refund.findMany({
      where: { status: 'RECHAZADO', manual_returned_at: null },
      select: SELECT,
      orderBy: { processed_at: 'asc' },
    });
    return rows.map(toView);
  }

  async markReturned(
    adminId: string,
    refundId: string,
    note: string,
    now: Date = new Date(),
  ): Promise<ManualRefundView> {
    await this.prisma.$transaction(async (tx) => {
      const refund = await tx.refund.findUnique({
        where: { id: refundId },
        select: { status: true, amount: true, manual_returned_at: true },
      });
      if (!refund) throw new NotFoundException('No encontramos ese reembolso.');
      if (refund.status !== 'RECHAZADO') {
        throw new ConflictException(
          'Ese reembolso no está pendiente de devolución a mano.',
        );
      }
      // Condicional: dos administradores a la vez no lo marcan dos veces.
      const { count } = await tx.refund.updateMany({
        where: { id: refundId, status: 'RECHAZADO', manual_returned_at: null },
        data: {
          manual_returned_at: now,
          manual_returned_by: adminId,
          manual_return_note: note,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          'Ese reembolso ya está marcado como devuelto.',
        );
      }
      await tx.auditLog.create({
        data: {
          actor_id: adminId,
          action: MANUAL_REFUND_AUDIT_ACTION,
          resource_type: 'refunds',
          resource_id: refundId,
          metadata: { amount: refund.amount.toString(), note },
        },
      });
    });

    const row = await this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      select: SELECT,
    });
    return toView(row);
  }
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
    returnedAt: row.manual_returned_at?.toISOString() ?? null,
    returnNote: row.manual_return_note,
  };
}
