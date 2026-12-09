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
 * Prueba piloto: IDs de profesionales (separados por coma) que cobran con split
 * aunque el flag general esté apagado. Sirve para probar con plata real en
 * producción sin que el resto salga del catálogo: el filtro de catálogo sigue
 * atado solo al flag general.
 */
export function splitPilotIds(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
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

/** `2027-01-15`: una fecha sin hora, que se toma como medianoche de Argentina. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * ENG-255: desde cuándo se cobra con split (`PAYMENTS_SPLIT_STARTS_AT`), para
 * avisarles antes a los que no vincularon su cuenta. Es solo el anuncio: lo que
 * de verdad prende el split sigue siendo `PAYMENTS_SPLIT_ENABLED`.
 *
 * Devuelve el ISO normalizado (`toISOString`), que es lo que se guarda en el
 * aviso y lo que lo deduplica: `2027-01-15` y `2027-01-15T00:00:00-03:00` son la
 * misma fecha. Una fecha sin hora es la medianoche de Argentina, no la de UTC
 * (que acá todavía es el día anterior). `null` si no está o no es una fecha.
 */
export function splitStartsAt(
  raw: string | undefined = process.env.PAYMENTS_SPLIT_STARTS_AT,
): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const instant = new Date(
    DATE_ONLY.test(value) ? `${value}T00:00:00-03:00` : value,
  );
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}
