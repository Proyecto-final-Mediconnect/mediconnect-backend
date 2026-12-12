/**
 * Compara lo que cargó el profesional con lo que devuelve el REFEPS (ENG-244).
 *
 * Lógica pura, sin HTTP, para probar cada caso con respuestas armadas a mano.
 *
 * Lo que el WS020 no documenta y se resolvió acá (ADR-021: la prueba con datos
 * reales queda para cuando llegue la cuenta SISA):
 * - Los valores de `estado`: se toma como habilitada lo que diga "habilitad…",
 *   "vigente", "activ…", "sí" o `true`; como no habilitada lo que diga "no …",
 *   "inhabilitad…", "baja", "suspendid…", "vencid…" o `false`. Si `estado` no
 *   viene o no se reconoce, se mira `vigente` (texto o booleano). Lo que no se
 *   reconoce en ninguno de los dos queda como `ESTADO_DESCONOCIDO`, distinto de
 *   `NO_HABILITADA`: un formato no previsto no puede pasar por una baja.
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
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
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

export type LicenseState = 'HABILITADA' | 'NO_HABILITADA' | 'DESCONOCIDO';

const ENABLED = [/^habilitad/, /^activ/, /^vigente$/, /^(si|s|true|1)$/];
const DISABLED = [
  /^no( |$)/,
  /^(n|false|0)$/,
  /^inhabilitad/,
  /^(dad[oa] de )?baja/,
  /^suspendid/,
  /^vencid/,
  /^caduc/,
  /^cancelad/,
  /^revocad/,
  /^anulad/,
  /^inactiv/,
];

function stateOf(value: unknown): LicenseState {
  const text = normalize(value);
  if (text === '') return 'DESCONOCIDO';
  if (DISABLED.some((re) => re.test(text))) return 'NO_HABILITADA';
  if (ENABLED.some((re) => re.test(text))) return 'HABILITADA';
  return 'DESCONOCIDO';
}

/** `estado` primero; si no viene o no se reconoce, `vigente`. */
export function licenseState(matricula: RefepsMatricula): LicenseState {
  const estado = stateOf(matricula.estado);
  return estado !== 'DESCONOCIDO' ? estado : stateOf(matricula.vigente);
}

export function isEnabled(matricula: RefepsMatricula): boolean {
  return licenseState(matricula) === 'HABILITADA';
}

/** Partículas que no identifican a nadie: "De", "La", "Del"… */
const PARTICLES = new Set([
  'de',
  'del',
  'la',
  'las',
  'los',
  'y',
  'e',
  'da',
  'di',
  'do',
  'dos',
  'van',
  'von',
]);

function lastNameWords(value: unknown): string[] {
  return normalize(value)
    .split(' ')
    .filter((word) => word !== '' && !PARTICLES.has(word));
}

/**
 * Apellidos compuestos: alcanza con que las palabras de uno estén todas, como
 * palabras completas, en el otro ("García" y "García López"). Se compara por
 * palabra y sin partículas para que "De" o "Li" no coincidan con cualquiera.
 */
function sameLastName(declared: string, registered: unknown): boolean {
  const a = normalize(declared);
  const b = normalize(registered);
  if (a === '' || b === '') return false;
  if (a === b) return true;
  const wordsA = lastNameWords(a);
  const wordsB = lastNameWords(b);
  if (wordsA.length === 0 || wordsB.length === 0) return false;
  const [shorter, longer] =
    wordsA.length <= wordsB.length ? [wordsA, wordsB] : [wordsB, wordsA];
  return shorter.every((word) => longer.includes(word));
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
    // Solo es una baja si todas las candidatas dicen que no: con un estado que
    // no sabemos leer, el administrador mira, pero no se toma como negativo.
    mismatches.push(
      candidates.every((m) => licenseState(m) === 'NO_HABILITADA')
        ? 'NO_HABILITADA'
        : 'ESTADO_DESCONOCIDO',
    );
  }
  if (!sameLastName(query.lastName, profesional.apellido)) {
    mismatches.push('APELLIDO');
  }

  return mismatches.length === 0
    ? { outcome: 'COINCIDE', mismatches: [], reason: null }
    : { outcome: 'NO_COINCIDE', mismatches, reason: null };
}
