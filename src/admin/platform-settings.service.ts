import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { UpdatePlatformSettingsDto } from './dto/update-platform-settings.dto';

export const PLATFORM_SETTINGS_AUDIT_ACTION = 'PLATFORM_SETTINGS_UPDATED';

/** `GET`/`PATCH /admin/settings` (ENG-258): la fila única de `platform_settings`. */
export interface PlatformSettingsView {
  commissionFirstPercent: number;
  commissionFollowupPercent: number;
  debtRecoveryCapPercent: number;
  debtDelistDays: number;
  updatedAt: string;
}

type SettingsRow = {
  commission_first_percent: Prisma.Decimal;
  commission_followup_percent: Prisma.Decimal;
  debt_recovery_cap_percent: Prisma.Decimal;
  debt_delist_days: number;
  updated_at: Date;
};

type EditableValues = Omit<PlatformSettingsView, 'updatedAt'>;

const FIELDS = [
  ['commissionFirstPercent', 'commission_first_percent'],
  ['commissionFollowupPercent', 'commission_followup_percent'],
  ['debtRecoveryCapPercent', 'debt_recovery_cap_percent'],
  ['debtDelistDays', 'debt_delist_days'],
] as const;

function toView(row: SettingsRow): PlatformSettingsView {
  return {
    commissionFirstPercent: row.commission_first_percent.toNumber(),
    commissionFollowupPercent: row.commission_followup_percent.toNumber(),
    debtRecoveryCapPercent: row.debt_recovery_cap_percent.toNumber(),
    debtDelistDays: row.debt_delist_days,
    updatedAt: row.updated_at.toISOString(),
  };
}

function editable(view: PlatformSettingsView): EditableValues {
  return Object.fromEntries(
    FIELDS.map(([key]) => [key, view[key]]),
  ) as EditableValues;
}

/**
 * ENG-258 — El administrador edita la comisión y las reglas de deuda
 * (ADR-019 §2 y §5). `CommissionService` las lee de la base en cada uso, sin
 * caché:
 * - Las comisiones rigen para las reservas nuevas: cada turno congela la suya
 *   en `commission_percent` (un turno anterior a ENG-210, con `null`, toma la
 *   vigente al pagar).
 * - El plazo de baja rige para las deudas nuevas: cada deuda congela su
 *   `delist_at` al crearse.
 * - El tope de recupero NO se congela: `ProfessionalDebtsService` lo lee en
 *   cada recupero, así que un cambio se aplica de inmediato, también a las
 *   deudas abiertas.
 */
@Injectable()
export class PlatformSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<PlatformSettingsView> {
    return toView(await this.findRow(this.prisma));
  }

  /**
   * Cambia solo los campos que vienen y deja en la auditoría los valores de
   * antes y los de después. Si nada cambia, no escribe ni audita.
   *
   * La fila se bloquea (`FOR UPDATE`) antes de leerla: con dos administradores
   * guardando a la vez, el segundo espera al primero y su `before` de
   * auditoría refleja lo que dejó el primero.
   */
  async update(
    adminId: string,
    dto: UpdatePlatformSettingsDto,
  ): Promise<PlatformSettingsView> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        select id from public.platform_settings where id = 1 for update
      `;
      const before = toView(await this.findRow(tx));

      const changes: Partial<EditableValues> = {};
      for (const [key] of FIELDS) {
        const value = dto[key];
        if (value !== undefined && value !== before[key]) changes[key] = value;
      }
      if (Object.keys(changes).length === 0) return before;

      const data: Prisma.PlatformSettingsUpdateInput = {
        updated_at: new Date(),
      };
      for (const [key, column] of FIELDS) {
        const value = changes[key];
        if (value === undefined) continue;
        if (column === 'debt_delist_days') data[column] = value;
        else data[column] = new Prisma.Decimal(value);
      }
      const after = toView(
        await tx.platformSettings.update({ where: { id: 1 }, data }),
      );

      await tx.auditLog.create({
        data: {
          actor_id: adminId,
          action: PLATFORM_SETTINGS_AUDIT_ACTION,
          // La fila es única (id = 1) y `resource_id` es un uuid: va vacío.
          resource_type: 'platform_settings',
          resource_id: null,
          metadata: { before: editable(before), after: editable(after) },
        },
      });
      return after;
    });
  }

  private async findRow(
    client: Pick<PrismaService, 'platformSettings'>,
  ): Promise<SettingsRow> {
    const row = await client.platformSettings.findUnique({ where: { id: 1 } });
    if (!row) {
      // La crea la migración de ENG-210.
      throw new InternalServerErrorException(
        'Falta la configuración de cobro de la plataforma.',
      );
    }
    return row;
  }
}
