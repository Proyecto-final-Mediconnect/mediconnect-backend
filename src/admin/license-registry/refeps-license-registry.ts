/**
 * El REFEPS por el servicio web WS020 de SISA (ENG-244, ADR-021).
 *
 * `GET /sisa/services/rest/profesional/obtener?usuario&clave&nrodoc`. Lo que
 * hay que saber del servicio:
 * - **Los errores vienen con HTTP 200** y el resultado en el cuerpo
 *   (`resultado`). Un status que no sea 2xx no viene de SISA (proxy, caída):
 *   429 es `CUOTA` y el resto `ERROR`.
 * - Se pide JSON (`Accept`). Si vuelve XML (la prueba del ADR lo devolvió así),
 *   se lee solo `resultado`; un `OK` en XML queda como `FORMATO` hasta probar
 *   con la cuenta real.
 * - Usuario y clave van en la URL, como pide el servicio: **la URL no se loguea
 *   nunca**, y los errores se registran solo por su tipo.
 */
import { Logger } from '@nestjs/common';
import {
  LicenseRegistry,
  unavailable,
  type LicenseCheckQuery,
  type LicenseCheckResult,
} from './license-registry';
import { compareWithRefeps, type RefepsProfesional } from './refeps-match';

export const REFEPS_URL =
  'https://sisa.msal.gov.ar/sisa/services/rest/profesional/obtener';
export const REFEPS_TIMEOUT_MS = 10_000;

export class RefepsLicenseRegistry extends LicenseRegistry {
  readonly source = 'refeps';
  readonly enabled = true;
  private readonly logger = new Logger(RefepsLicenseRegistry.name);
  /** Reemplazable en los tests. */
  fetchFn: typeof fetch = (...args) => fetch(...args);

  constructor(
    private readonly user: string,
    private readonly password: string,
    private readonly url: string = REFEPS_URL,
  ) {
    super();
  }

  async check(query: LicenseCheckQuery): Promise<LicenseCheckResult> {
    const url = new URL(this.url);
    url.searchParams.set('usuario', this.user);
    url.searchParams.set('clave', this.password);
    url.searchParams.set('nrodoc', query.dni);

    let body: string;
    try {
      const response = await this.fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(REFEPS_TIMEOUT_MS),
      });
      if (!response.ok) {
        // SISA responde los errores con 200: otro status es un proxy o el
        // servidor caído, con un cuerpo que no es suyo (HTML).
        void response.body?.cancel().catch(() => undefined);
        this.logger.warn(`El REFEPS respondió HTTP ${response.status}.`);
        return unavailable(response.status === 429 ? 'CUOTA' : 'ERROR');
      }
      body = await response.text();
    } catch (error) {
      const name = (error as Error)?.name;
      this.logger.warn(`El REFEPS no respondió (${name}).`);
      return unavailable(
        name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'ERROR',
      );
    }

    const parsed = parseBody(body);
    if (!parsed) return unavailable('FORMATO');
    const { profesional, format } = parsed;

    switch (normalizeResultado(profesional.resultado)) {
      case 'OK':
        return format === 'xml'
          ? unavailable('FORMATO')
          : compareWithRefeps(query, profesional);
      case 'REGISTRO_NO_ENCONTRADO':
        return { outcome: 'NO_FIGURA', mismatches: [], reason: null };
      case 'ERROR_AUTENTICACION':
        this.logger.error('El REFEPS rechazó las credenciales SISA.');
        return unavailable('AUTENTICACION');
      case 'NO_TIENE_QUOTA_DISPONIBLE':
        this.logger.warn('La cuenta SISA no tiene cuota disponible.');
        return unavailable('CUOTA');
      case 'ERROR':
        return unavailable('ERROR');
      default:
        return unavailable('FORMATO');
    }
  }
}

/** La documentación lo escribe "REGISTRO NO ENCONTRADO", con espacios. */
function normalizeResultado(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toUpperCase().replace(/\s+/g, '_')
    : '';
}

/** JSON con o sin envoltorio `Profesional`; de un XML, solo `resultado`. */
export function parseBody(
  body: string,
): { profesional: RefepsProfesional; format: 'json' | 'xml' } | null {
  const text = body.trim();
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      const inner = data.Profesional ?? data.profesional;
      const profesional = (
        typeof inner === 'object' && inner !== null ? inner : data
      ) as RefepsProfesional;
      return { profesional, format: 'json' };
    } catch {
      return null;
    }
  }
  const match = /<resultado>([^<]*)<\/resultado>/i.exec(text);
  return match ? { profesional: { resultado: match[1] }, format: 'xml' } : null;
}
