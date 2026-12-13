import { SettleDebtDto } from './settle-debt.dto';

/**
 * Cuerpo de `POST /admin/manual-refunds/:id/returned` (ENG-261): cómo se le
 * devolvió la plata al paciente (p. ej. "Transferencia del 14/12, op. 123").
 * Mismas reglas que la nota de una deuda saldada a mano.
 */
export class ReturnRefundDto extends SettleDebtDto {}
