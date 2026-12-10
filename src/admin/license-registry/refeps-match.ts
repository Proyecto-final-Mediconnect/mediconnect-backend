/**
 * Compara lo que cargó el profesional con lo que devuelve el REFEPS (ENG-244).
 *
 * Lógica pura, sin HTTP, para probar cada caso con respuestas armadas a mano.
 *
 * Lo que el WS020 no documenta y se resolvió acá (ADR-021: la prueba con datos
 * reales queda para cuando llegue la cuenta SISA):
 * - Los valores de `estado`: se toma como habilitada lo que diga "habilitad…",
 *   "vigente", "activ…" o "sí", sin "no" adelante. Si `estado` no viene, se mira
 *   `vigente`. Lo que no se reconoce cuenta como **no habilitada**: es una
 *   alerta para que el administrador mire, no un rechazo.
 * - La jurisdicción: se compara por nombre (`jurisdiccion` o `provincia`), sin
 *   tildes ni mayúsculas y con los alias de CABA y Nación.
 */
import {
  LICENSE_JURISDICTIONS,
  type LicenseJurisdiction,
} from '../../professionals/license-jurisdiction';
import type {
  LicenseCheckQuery,
  LicenseCheckResult,
  LicenseMismatch,
} from './license-registry';

/** Una matrícula como la devuelve el WS020 (solo lo que se usa). */
export interface RefepsMatricula {
  matricula?: unknown;
  jurisdiccion?: unknown;
  provincia?: unknown;
  estado?: unknown;
  vigente?: unknown;
}

export interface RefepsProfesional {
  resultado?: unknown;
  apellido?: unknown;
  matriculas?: {
    matricula?: RefepsMatricula | RefepsMatricula[] | null;
  } | null;
}

/** Sin tildes, en minúscula y con un solo espacio. */
export function normalize(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
    : '';
}

/** Solo los dígitos: "MP 45.120" y "45120" son la misma matrícula. */
function licenseDigits(value: unknown): string {
  return normalize(value).replace(/\D/g, '').replace(/^0+/, '');
}

const ALIASES: Partial<Record<LicenseJurisdiction, string[]>> = {
  NACION: ['nacion', 'nacional', 'ministerio de salud de la nacion'],
  CABA: [
    'ciudad autonoma de buenos aires',
    'caba',
    'capital federal',
    'ciudad de buenos aires',
  ],
  TIERRA_DEL_FUEGO: [
    'tierra del fuego',
    'tierra del fuego antartida e islas del atlantico sur',
  ],
};

function sameJurisdiction(
  code: LicenseJurisdiction,
  matricula: RefepsMatricula,
): boolean {
  const names = ALIASES[code] ?? [normalize(LICENSE_JURISDICTIONS[code])];
  return [matricula.jurisdiccion, matricula.provincia]
    .map(normalize)
    .some((value) => value !== '' && names.includes(value));
}

export function isEnabled(matricula: RefepsMatricula): boolean {
  const estado = normalize(matricula.estado);
  const value = estado !== '' ? estado : normalize(matricula.vigente);
  if (
    value === '' ||
    value.startsWith('no ') ||
    value === 'no' ||
    value === 'n'
  ) {
    return false;
  }
  return (
    /^habilitad/.test(value) ||
    /^activ/.test(value) ||
    value === 'vigente' ||
    value === 'si' ||
    value === 's' ||
    value === 'true' ||
    value === '1'
  );
}

/** Apellidos compuestos: alcanza con que uno contenga al otro. */
function sameLastName(declared: string, registered: unknown): boolean {
  const a = normalize(declared);
  const b = normalize(registered);
  return a !== '' && b !== '' && (a === b || a.includes(b) || b.includes(a));
}

export function matriculasOf(
  profesional: RefepsProfesional,
): RefepsMatricula[] {
  const list = profesional.matriculas?.matricula;
  if (!list) return [];
  return (Array.isArray(list) ? list : [list]).filter(
    (m): m is RefepsMatricula => typeof m === 'object' && m !== null,
  );
}

/** El resultado para una respuesta `OK`. */
export function compareWithRefeps(
  query: LicenseCheckQuery,
  profesional: RefepsProfesional,
): LicenseCheckResult {
  const number = licenseDigits(query.licenseNumber);
  const sameNumber = matriculasOf(profesional).filter(
    (m) => number !== '' && licenseDigits(m.matricula) === number,
  );
  const candidates = query.jurisdiction
    ? sameNumber.filter((m) => sameJurisdiction(query.jurisdiction!, m))
    : [];

  const mismatches: LicenseMismatch[] = [];
  if (sameNumber.length === 0) {
    mismatches.push('MATRICULA');
  } else if (candidates.length === 0) {
    mismatches.push('JURISDICCION');
  } else if (!candidates.some(isEnabled)) {
    mismatches.push('NO_HABILITADA');
  }
  if (!sameLastName(query.lastName, profesional.apellido)) {
    mismatches.push('APELLIDO');
  }

  return mismatches.length === 0
    ? { outcome: 'COINCIDE', mismatches: [], reason: null }
    : { outcome: 'NO_COINCIDE', mismatches, reason: null };
}
