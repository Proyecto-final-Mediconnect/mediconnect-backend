import { Transform } from 'class-transformer';
import { IsString, Length } from 'class-validator';

export const MIN_SETTLEMENT_NOTE_LENGTH = 5;
export const MAX_SETTLEMENT_NOTE_LENGTH = 500;

/**
 * Cuerpo de `POST /admin/debts/:id/settlement` (ENG-210): cómo saldó el
 * profesional la deuda por fuera (p. ej. "Transferencia del 05/12, op. 123").
 * Queda en la deuda y en la auditoría.
 */
export class SettleDebtDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString({ message: 'La nota tiene que ser texto.' })
  @Length(MIN_SETTLEMENT_NOTE_LENGTH, MAX_SETTLEMENT_NOTE_LENGTH, {
    message: `La nota tiene que tener entre ${MIN_SETTLEMENT_NOTE_LENGTH} y ${MAX_SETTLEMENT_NOTE_LENGTH} caracteres.`,
  })
  note!: string;
}
