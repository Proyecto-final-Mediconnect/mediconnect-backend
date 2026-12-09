import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  type CommissionRates,
  commissionPercentFor,
  paymentBreakdown,
  PRIOR_CONSULTATION_STATUSES,
} from './commission';

/** La fila única de `platform_settings` (ADR-019 §2 y §5). */
export interface PlatformSettings extends CommissionRates {
  debtRecoveryCapPercent: Prisma.Decimal;
  debtDelistDays: number;
}

export interface PricePreviewRow {
  commissionPercent: number;
  commission: number;
  netBeforeMercadoPago: number;
}

/** `GET /professionals/me/price-preview` (ENG-212). */
export interface PricePreview {
  price: number;
  firstConsultation: PricePreviewRow;
  followUp: PricePreviewRow;
}

/** Lo que se congela en el turno al reservar. */
export interface FrozenCommission {
  commission_percent: Prisma.Decimal;
  is_first_consultation: boolean;
}

/**
 * ENG-210 — Comisión de la plataforma (ADR-019 §2).
 *
 * El porcentaje se congela en el turno al reservar: 10 % si es la primera
 * consulta del paciente con ese profesional, 5 % las siguientes (los valores
 * salen de `platform_settings`). Una reprogramación es el mismo turno, así que
 * conserva el porcentaje.
 */
@Injectable()
export class CommissionService {
  constructor(private readonly prisma: PrismaService) {}

  async settings(): Promise<PlatformSettings> {
    const row = await this.prisma.platformSettings.findUnique({
      where: { id: 1 },
    });
    if (!row) {
      // La crea la migración de ENG-210: sin ella no hay con qué cobrar.
      throw new InternalServerErrorException(
        'Falta la configuración de cobro de la plataforma.',
      );
    }
    return {
      firstPercent: row.commission_first_percent,
      followUpPercent: row.commission_followup_percent,
      debtRecoveryCapPercent: row.debt_recovery_cap_percent,
      debtDelistDays: row.debt_delist_days,
    };
  }

  /**
   * ENG-212: cuánto le quedaría al profesional de una consulta de `price`, en
   * una primera consulta y en las siguientes, antes del costo de MercadoPago
   * (que depende del plazo de cobro que elija en su cuenta y no se estima).
   */
  async preview(price: Prisma.Decimal.Value): Promise<PricePreview> {
    const rates = await this.settings();
    const row = (percent: Prisma.Decimal): PricePreviewRow => {
      const { gross, commission } = paymentBreakdown({
        gross: price,
        commissionPercent: percent,
      });
      return {
        commissionPercent: percent.toNumber(),
        commission: commission.toNumber(),
        netBeforeMercadoPago: gross.minus(commission).toNumber(),
      };
    };
    return {
      price: new Prisma.Decimal(price).toNumber(),
      firstConsultation: row(rates.firstPercent),
      followUp: row(rates.followUpPercent),
    };
  }

  /** La comisión a congelar en un turno nuevo. */
  async freezeForBooking(
    patientId: string,
    professionalId: string,
  ): Promise<FrozenCommission> {
    const [rates, isFirst] = await Promise.all([
      this.settings(),
      this.isFirstConsultation(patientId, professionalId),
    ]);
    return {
      commission_percent: commissionPercentFor(rates, isFirst),
      is_first_consultation: isFirst,
    };
  }

  /**
   * El porcentaje con el que se cobra el turno, revisado justo antes de cobrar.
   *
   * Dos reservas simultáneas de un paciente nuevo salen las dos como "primera"
   * (ninguna está pagada todavía). Al ir a pagar la segunda, la primera ya está
   * CONFIRMADA: esta se baja al porcentaje de las siguientes, así no pagan el
   * 10 % las dos (ADR-019 §2). Solo baja, nunca sube, y el paciente paga lo
   * mismo: la comisión la absorbe el profesional.
   *
   * Un turno reservado antes de ENG-210 (porcentaje `null`) lo recibe acá.
   */
  async resolveForCheckout(appointment: {
    id: string;
    patient_id: string;
    professional_id: string;
  }): Promise<Prisma.Decimal> {
    const current = await this.prisma.appointment.findUnique({
      where: { id: appointment.id },
      select: { commission_percent: true, is_first_consultation: true },
    });

    const frozen =
      current?.commission_percent != null &&
      current.is_first_consultation !== null;
    if (frozen && !current.is_first_consultation) {
      return current.commission_percent!;
    }

    const isFirst = await this.isFirstConsultation(
      appointment.patient_id,
      appointment.professional_id,
      appointment.id,
    );
    if (frozen && isFirst) {
      return current.commission_percent!;
    }

    const percent = commissionPercentFor(await this.settings(), isFirst);
    await this.prisma.appointment.update({
      where: { id: appointment.id },
      data: { commission_percent: percent, is_first_consultation: isFirst },
    });
    return percent;
  }

  private async isFirstConsultation(
    patientId: string,
    professionalId: string,
    excludeAppointmentId?: string,
  ): Promise<boolean> {
    const prior = await this.prisma.appointment.count({
      where: {
        patient_id: patientId,
        professional_id: professionalId,
        status: { in: [...PRIOR_CONSULTATION_STATUSES] },
        ...(excludeAppointmentId ? { id: { not: excludeAppointmentId } } : {}),
      },
    });
    return prior === 0;
  }
}
