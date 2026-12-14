/**
 * El texto de un estudio en PDF antes de seudonimizarlo:
 *
 * 1. `matchPatient`: el estudio tiene que ser del paciente (su DNI o su nombre).
 * 2. `trimStudyText`: se recorta el encabezado y el pie (lo que identifica al
 *    paciente, al laboratorio y al que firma), que el borrador no necesita.
 * 3. `STUDY_PATTERNS`: lo que la seudonimización general no conoce y un informe
 *    sí trae: nº de protocolo u orden, médico solicitante y matrículas de
 *    terceros.
 *
 * Sin dependencias: lo importa el pipeline que corre en GitHub Actions.
 */
import type { MarkerKind } from '../pseudonymization/markers';
import {
  compilePattern,
  digitsPattern,
  foldText,
  onlyDigits,
} from '../pseudonymization/text-match';

/** Menos que esto, sacando espacios, es un escaneo o un PDF vacío. */
export const MIN_TEXT_CHARS = 40;

/** Si el PDF tiene texto para leer (sin OCR, un escaneo no tiene). */
export function hasReadableText(pages: readonly string[]): boolean {
  return pages.join('').replace(/\s+/g, '').length >= MIN_TEXT_CHARS;
}

export interface StudyPatient {
  firstName: string;
  lastName: string;
  dni?: string | null;
}

export type PatientMatch =
  | { ok: true; by: 'DNI' | 'NOMBRE' }
  | { ok: false; reason: 'OTRO_DNI' | 'SIN_COINCIDENCIA' };

/** Un DNI rotulado: "DNI: 30.123.456", "D.N.I. 30123456", "Documento Nº 5.432.109". */
/* eslint-disable security/detect-unsafe-regex -- sin cuantificadores anidados ambiguos; medido en study-text.spec.ts */
const LABELED_DNI =
  /(?:\bd\.?\s?n\.?\s?i\.?|\bdocumento|\bdoc\.)[ \t]{0,3}(?:n(?:ú|u)mero|nro\.?|n[°º]|#)?[ \t]{0,3}:?[ \t]{0,3}(\d{1,2}\.?\d{3}\.?\d{3})(?!\d)/giu;
/* eslint-enable security/detect-unsafe-regex */

/**
 * Si el estudio es del paciente. Alcanza con su DNI; si el estudio trae un DNI
 * rotulado que no es el suyo, se rechaza aunque coincida el nombre (un homónimo).
 * Sin DNI, tienen que estar su apellido entero y su primer nombre, como palabras.
 */
export function matchPatient(
  pages: readonly string[],
  patient: StudyPatient,
): PatientMatch {
  const text = pages.join('\n');
  const dni = onlyDigits(patient.dni ?? '');

  if (dni.length >= 7) {
    const own = compilePattern(`(?<![\\d])${digitsPattern(dni)}(?![\\d])`, 'u');
    if (own.test(text)) return { ok: true, by: 'DNI' };
    for (const match of text.matchAll(LABELED_DNI)) {
      if (onlyDigits(match[1]) !== dni) {
        return { ok: false, reason: 'OTRO_DNI' };
      }
    }
  }

  const words = new Set(foldText(text).split(/[^\p{L}]+/u));
  const lastNames = foldText(patient.lastName)
    .split(/[\s-]+/)
    .filter((w) => w.length > 0);
  const firstName = foldText(patient.firstName).split(/[\s-]+/)[0] ?? '';
  if (
    lastNames.length > 0 &&
    firstName.length > 0 &&
    lastNames.every((w) => words.has(w)) &&
    words.has(firstName)
  ) {
    return { ok: true, by: 'NOMBRE' };
  }
  return { ok: false, reason: 'SIN_COINCIDENCIA' };
}

/**
 * Rótulos de un encabezado o un pie: datos del paciente, de la cobertura, del
 * pedido y de quien firma. Un renglón que los tiene no es parte del resultado.
 */
const HEADER_LABELS = [
  'paciente',
  'nombre',
  'apellido',
  'apellido y nombre',
  'dni',
  'd.n.i.',
  'documento',
  'doc.',
  'edad',
  'sexo',
  'fecha de nacimiento',
  'f. nac.',
  'nacimiento',
  'obra social',
  'cobertura',
  'prepaga',
  'afiliado',
  'n° afiliado',
  'nº afiliado',
  'credencial',
  'domicilio',
  'direccion',
  'telefono',
  'tel.',
  'tel',
  'celular',
  'email',
  'e-mail',
  'mail',
  'historia clinica',
  'h.c.',
  'hc',
  'protocolo',
  'n° de protocolo',
  'medico solicitante',
  'solicitado por',
  'solicitante',
  'derivado por',
  'firma',
  'firmado por',
  'validado por',
  'informado por',
  'matricula',
  'm.n.',
  'm.p.',
  'bioquimico',
  'bioquimica',
  'cuit',
  'cuil',
].map(foldText);

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Un rótulo seguido de dos puntos en cualquier lugar del renglón, o al principio. */
const LABEL_WITH_COLON = compilePattern(
  `(?:^|[^\\p{L}])(?:${HEADER_LABELS.map(escape).join('|')})[ \\t]*:`,
  'u',
);
const LABEL_AT_START = compilePattern(
  `^(?:${HEADER_LABELS.map(escape).join('|')})(?:[ \\t]|$)`,
  'u',
);
/** Web, mail o "Página 1 de 3". */
const FOOTER_LINE =
  /(?:www\.|https?:\/\/|@|\bp(?:a|á)g(?:ina|\.)?\s*\d+\s*(?:de|\/)\s*\d+)/iu;

export interface TrimmedStudy {
  /** El cuerpo del informe: lo único que se seudonimiza y se puede mandar. */
  body: string;
  /** Cuántos renglones se sacaron. Sin datos: se puede auditar. */
  removedLines: number;
}

/**
 * Saca el encabezado y el pie:
 * - los renglones que se repiten en dos o más páginas (membrete, pie);
 * - los que tienen un rótulo de identificación ("Paciente:", "DNI", "Médico
 *   solicitante:", "M.P.");
 * - la web, el mail y la numeración de páginas.
 *
 * Es un recorte de más, no de menos: lo que quede igual pasa por las tres capas
 * de la seudonimización y por `STUDY_PATTERNS`.
 */
export function trimStudyText(pages: readonly string[]): TrimmedStudy {
  const pageLines = pages.map((page) =>
    page
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0),
  );

  const pagesWith = new Map<string, number>();
  for (const lines of pageLines) {
    for (const key of new Set(lines.map(foldText))) {
      pagesWith.set(key, (pagesWith.get(key) ?? 0) + 1);
    }
  }
  const repeated = (line: string) =>
    pageLines.length > 1 && (pagesWith.get(foldText(line)) ?? 0) > 1;

  let removedLines = 0;
  const kept: string[] = [];
  for (const lines of pageLines) {
    for (const line of lines) {
      const folded = foldText(line);
      if (
        repeated(line) ||
        LABEL_WITH_COLON.test(folded) ||
        LABEL_AT_START.test(folded) ||
        FOOTER_LINE.test(line)
      ) {
        removedLines++;
        continue;
      }
      kept.push(line);
    }
  }
  return { body: kept.join('\n'), removedLines };
}

/**
 * Patrones propios de los informes de estudios, para la capa 2 de la
 * seudonimización (`Pseudonymizer.pseudonymize(..., STUDY_PATTERNS)`). Van
 * antes que los generales.
 */
/* eslint-disable security/detect-unsafe-regex -- sin cuantificadores anidados ambiguos; medido en study-text.spec.ts */
export const STUDY_PATTERNS: readonly (readonly [MarkerKind, RegExp])[] = [
  // "Protocolo Nº 2026-004512", "Orden: 778812", "Muestra 45/1209".
  [
    'PROTOCOLO',
    /(?<=\b(?:protocolo|orden|muestra|ingreso|pedido|historia\s+cl(?:í|i)nica|h\.?\s?c\.?)[ \t]{0,3}(?:n(?:ú|u)mero|nro\.?|n[°º]|#)?[ \t]{0,3}:?[ \t]{0,3})[A-Za-z]{0,4}-?\d[\d/.-]{2,20}/giu,
  ],
  // Matrículas de terceros: "M.N. 123456", "MP 4512", "MP 4.512", "Matrícula 33210".
  [
    'MATRICULA',
    /\b(?:m\.[ \t]?[np]\.?|m[np]|mat(?:r(?:í|i)cula)?\.?)[ \t]{0,3}(?:n[°º]|nro\.?)?[ \t]{0,3}:?[ \t]{0,3}(?:\d{1,3}(?:\.\d{3}){1,2}|\d{3,7})\b/giu,
  ],
  // El que pide, firma o valida: "Médico solicitante: Dr. Juan Pérez",
  // "Validado por: Bioq. ANA RUIZ".
  [
    'PERSONA',
    /(?<=(?:[Mm](?:é|e)dic[oa][ \t]+solicitante|[Ss]olicitad[oa][ \t]+por|[Ss]olicitante|[Dd]erivad[oa][ \t]+por|[Ff]irmad[oa][ \t]+por|[Vv]alidad[oa][ \t]+por|[Ii]nformad[oa][ \t]+por|[Ii]nform(?:ó|o)|[Pp]rofesional)[ \t]{0,3}:?[ \t]{0,3})(?:(?:[Dd]ra?\.?|[Dd]octora?|[Bb]ioq\.?|[Ll]ic\.?)[ \t]{1,3})?\p{Lu}[\p{L}'.-]{0,40}(?:[ \t]{1,3}\p{Lu}[\p{L}'.-]{0,40}){0,3}/gu,
  ],
  // Un nombre después de un título, en cualquier parte: "la Dra. Sofía Ibarra".
  [
    'PERSONA',
    /(?<=\b(?:[Dd]ra?\.|[Dd]octora?|[Bb]ioq\.|[Ll]ic\.)[ \t]{1,3})\p{Lu}[\p{L}'-]{1,40}(?:[ \t]{1,3}\p{Lu}[\p{L}'-]{1,40}){0,3}/gu,
  ],
];
/* eslint-enable security/detect-unsafe-regex */
