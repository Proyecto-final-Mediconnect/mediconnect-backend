import { applyDecorators } from '@nestjs/common';
import { IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

export const MIN_SETTINGS_PERCENT = 0;
export const MAX_SETTINGS_PERCENT = 50;
/** La base exige `debt_recovery_cap_percent > 0`: con 2 decimales, 0,01. */
export const MIN_DEBT_RECOVERY_CAP_PERCENT = 0.01;
export const MIN_DEBT_DELIST_DAYS = 1;
export const MAX_DEBT_DELIST_DAYS = 365;

/**
 * Un porcentaje de `platform_settings`: de `min` (0 por defecto) a 50, con
 * hasta 2 decimales.
 */
const Percent = (label: string, min = MIN_SETTINGS_PERCENT) =>
  applyDecorators(
    IsOptional(),
    IsNumber(
      { maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false },
      { message: `${label} tiene que ser un número con hasta 2 decimales.` },
    ),
    Min(min, {
      message:
        min > 0
          ? `${label} tiene que ser mayor a 0 % (mínimo ${min.toLocaleString('es-AR')} %).`
          : `${label} no puede ser menor a ${min} %.`,
    }),
    Max(MAX_SETTINGS_PERCENT, {
      message: `${label} no puede ser mayor a ${MAX_SETTINGS_PERCENT} %.`,
    }),
  );

/**
 * Cuerpo de `PATCH /admin/settings` (ENG-258): los porcentajes de comisión y
 * las reglas de deuda de `platform_settings`. Todos opcionales: se cambia solo
 * lo que viene. Las comisiones rigen para las reservas nuevas (cada turno
 * congela la suya) y el plazo de baja, para las deudas nuevas (cada deuda
 * congela su `delist_at`). El tope de recupero se lee en cada recupero, así
 * que se aplica de inmediato, también a las deudas abiertas.
 */
export class UpdatePlatformSettingsDto {
  @Percent('La comisión de la primera consulta')
  commissionFirstPercent?: number;

  @Percent('La comisión de las consultas siguientes')
  commissionFollowupPercent?: number;

  @Percent('El tope de recupero de deuda', MIN_DEBT_RECOVERY_CAP_PERCENT)
  debtRecoveryCapPercent?: number;

  @IsOptional()
  @IsInt({ message: 'Los días hasta la baja tienen que ser un número entero.' })
  @Min(MIN_DEBT_DELIST_DAYS, {
    message: `Los días hasta la baja no pueden ser menos de ${MIN_DEBT_DELIST_DAYS}.`,
  })
  @Max(MAX_DEBT_DELIST_DAYS, {
    message: `Los días hasta la baja no pueden ser más de ${MAX_DEBT_DELIST_DAYS}.`,
  })
  debtDelistDays?: number;
}
