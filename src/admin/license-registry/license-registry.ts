/**
 * Consulta de una matrícula en un registro oficial (ENG-244, ADR-021).
 *
 * Es un puerto: hoy la fuente es el REFEPS (WS020 de SISA) y, sin
 * credenciales, una implementación que responde "no disponible". Cambiar de
 * fuente (WS021, la API nueva del Ministerio, un colegio) no toca el flujo.
 *
 * El resultado es **evidencia para el administrador**, nunca una decisión: que
 * la matrícula exista y esté habilitada no prueba que quien se registró sea
 * esa persona.
 */
import type { LicenseJurisdiction } from '../../professionals/license-jurisdiction';

export type LicenseCheckOutcome =
  /** Misma matrícula, misma jurisdicción, habilitada y mismo apellido. */
  | 'COINCIDE'
  /** Figura, pero algo no coincide: va en `mismatches`. */
  | 'NO_COINCIDE'
  /** El registro no tiene a nadie con ese DNI. */
  | 'NO_FIGURA'
  /** No se pudo consultar: va en `reason`. */
  | 'NO_DISPONIBLE';

export type LicenseMismatch =
  /** Ninguna matrícula con ese número. */
  | 'MATRICULA'
  /** El número está, pero en otra jurisdicción. */
  | 'JURISDICCION'
  /** El registro dice que la matrícula no está habilitada. */
  | 'NO_HABILITADA'
  /**
   * El registro informa un estado que no sabemos leer (ni habilitada ni no
   * habilitada). Para que el administrador mire; nunca cuenta como baja.
   */
  | 'ESTADO_DESCONOCIDO'
  | 'APELLIDO';

export type LicenseUnavailableReason =
  | 'SIN_CREDENCIALES'
  /** El profesional se registró antes de que se pidiera el DNI. */
  | 'SIN_DNI'
  | 'AUTENTICACION'
  | 'CUOTA'
  | 'ERROR'
  | 'TIMEOUT'
  /** Respondió algo que no sabemos leer. */
  | 'FORMATO';

export interface LicenseCheckResult {
  outcome: LicenseCheckOutcome;
  /** Solo en `NO_COINCIDE`. */
  mismatches: LicenseMismatch[];
  /** Solo en `NO_DISPONIBLE`. */
  reason: LicenseUnavailableReason | null;
}

export interface LicenseCheckQuery {
  dni: string;
  lastName: string;
  licenseNumber: string;
  jurisdiction: LicenseJurisdiction | null;
}

/** Token de Nest del puerto. */
export abstract class LicenseRegistry {
  /** Nombre corto de la fuente, para la auditoría (`refeps`, `ninguna`). */
  abstract readonly source: string;
  /** Si de verdad consulta algo. Sin credenciales, no: el job no corre (ENG-245). */
  abstract readonly enabled: boolean;
  /** Nunca lanza: cualquier falla es `NO_DISPONIBLE`. */
  abstract check(query: LicenseCheckQuery): Promise<LicenseCheckResult>;
}

export function unavailable(
  reason: LicenseUnavailableReason,
): LicenseCheckResult {
  return { outcome: 'NO_DISPONIBLE', mismatches: [], reason };
}

/** Sin credenciales SISA: todo sigue como antes, con la validación manual. */
export class UnavailableLicenseRegistry extends LicenseRegistry {
  readonly source = 'ninguna';
  readonly enabled = false;

  check(): Promise<LicenseCheckResult> {
    return Promise.resolve(unavailable('SIN_CREDENCIALES'));
  }
}
