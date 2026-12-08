import { applyDecorators } from '@nestjs/common';
import { IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

export const MIN_SETTINGS_PERCENT = 0;
export const MAX_SETTINGS_PERCENT = 50;
export const MIN_DEBT_DELIST_DAYS = 1;
export const MAX_DEBT_DELIST_DAYS = 365;

/** Un porcentaje de `platform_settings`: de 0 a 50, con hasta 2 decimales. */
const Percent = (label: string) =>
  applyDecorators(
    IsOptional(),
    IsNumber(
      { maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false },
      { message: `${label} tiene que ser un número con hasta 2 decimales.` },
    ),
    Min(MIN_SETTINGS_PERCENT, {
      message: `${label} no puede ser menor a ${MIN_SETTINGS_PERCENT} %.`,
    }),
    Max(MAX_SETTINGS_PERCENT, {
      message: `${label} no puede ser mayor a ${MAX_SETTINGS_PERCENT} %.`,
    }),
  );

/**
 * Cuerpo de `PATCH /admin/settings` (ENG-258): los porcentajes de comisión y
 * las reglas de deuda de `platform_settings`. Todos opcionales: se cambia solo
 * lo que viene. Aplican a las reservas y deudas nuevas; lo ya congelado en un
 * turno o una deuda no se toca.
 */
export class UpdatePlatformSettingsDto {
  @Percent('La comisión de la primera consulta')
  commissionFirstPercent?: number;

  @Percent('La comisión de las consultas siguientes')
  commissionFollowupPercent?: number;

  @Percent('El tope de recupero de deuda')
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
