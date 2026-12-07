import { Prisma } from '../../generated/prisma/client';

/**
 * ENG-210 (ADR-019 §9): si el cobro es con split. Mismo flag que lee
 * `MercadoPagoAccountService.isSplitEnabled`; acá va como función pura para los
 * filtros de catálogo y reserva, que no dependen del módulo de pagos.
 */
export function isSplitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAYMENTS_SPLIT_ENABLED === 'true';
}

/**
 * Con el split prendido, un profesional sin una cuenta de MercadoPago que sirva
 * no puede cobrar: sale del catálogo y no se lo puede reservar. `ERROR` entra
 * porque el token puede seguir vigente (fue un refresh que falló); es el mismo
 * criterio que usa `getAccessToken`. Con el flag apagado no filtra nada.
 */
export function withPaymentAccount(
  splitEnabled: boolean = isSplitEnabled(),
): Prisma.ProfessionalWhereInput {
  return splitEnabled
    ? { payment_account: { is: { status: { in: ['VINCULADA', 'ERROR'] } } } }
    : {};
}
