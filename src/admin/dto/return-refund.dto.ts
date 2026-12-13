import { IsBoolean, IsOptional } from 'class-validator';
import { SettleDebtDto } from './settle-debt.dto';

/**
 * Cuerpo de `POST /admin/manual-refunds/:id/returned` (ENG-261): cómo se le
 * devolvió la plata al paciente (p. ej. "Transferencia del 14/12, op. 123").
 * Mismas reglas que la nota de una deuda saldada a mano.
 */
export class ReturnRefundDto extends SettleDebtDto {
  /**
   * El administrador confirmó por fuera lo que no se puede consultar en
   * MercadoPago porque el profesional ya no tiene la cuenta vinculada: que el
   * paciente no reclamó el pago a su banco o, si el reembolso ya se había
   * pedido, que figura rechazado o cancelado. Ver `manualCheck` en la lista.
   */
  @IsOptional()
  @IsBoolean({ message: 'La confirmación tiene que ser verdadero o falso.' })
  verifiedWithoutMercadoPago?: boolean;
}
