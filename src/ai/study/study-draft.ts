/**
 * Lo que propone la IA a partir de un estudio en PDF: tipo de estudio, fecha,
 * resultados (analito, valor, unidad, rango de referencia) y conclusión.
 *
 * La IA nunca escribe la HC: esto queda como borrador hasta que el profesional
 * lo compara con el PDF, lo corrige y lo firma (`StudyDraftsService.sign`).
 *
 * Sin dependencias: lo importa el pipeline que corre en GitHub Actions.
 */

export interface StudyResult {
  analyte: string;
  value: string;
  unit: string;
  referenceRange: string;
}

export interface StudyDraft {
  studyType: string;
  /** Tal como figura en el estudio (no se interpreta). Vacío si no figura. */
  date: string;
  /** El laboratorio o la institución que hizo el estudio. Vacío si no figura. */
  institution: string;
  results: StudyResult[];
  conclusion: string;
}

/** Topes. Los mismos que el DTO de la firma (`SignStudyDraftDto`). */
export const STUDY_LIMITS = {
  studyType: 200,
  date: 40,
  institution: 200,
  results: 100,
  analyte: 200,
  value: 100,
  unit: 50,
  referenceRange: 200,
  conclusion: 5000,
} as const;

const RESULT_FIELDS = ['analyte', 'value', 'unit', 'referenceRange'] as const;
const TOP_FIELDS = [
  'studyType',
  'date',
  'institution',
  'results',
  'conclusion',
] as const;
/**
 * Los borradores guardados antes de que existiera `institution` no lo traen:
 * se leen igual, con la institución vacía.
 */
const OPTIONAL_TOP_FIELDS: readonly string[] = ['institution'];

/** El esquema que se le pide al modelo (salida estructurada). */
export const STUDY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    studyType: { type: 'string' },
    date: { type: 'string' },
    institution: { type: 'string' },
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          analyte: { type: 'string' },
          value: { type: 'string' },
          unit: { type: 'string' },
          referenceRange: { type: 'string' },
        },
        required: [...RESULT_FIELDS],
        additionalProperties: false,
      },
    },
    conclusion: { type: 'string' },
  },
  required: [...TOP_FIELDS],
  additionalProperties: false,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameKeys(record: Record<string, unknown>, keys: readonly string[]) {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > max ? null : trimmed;
}

/**
 * Valida lo que devolvió el modelo (o lo que hay guardado) contra el esquema.
 * `null` si sobra o falta algo, si algo no es texto o si pasa un tope. Las
 * marcas de verificación (`unverified`) se ignoran: se recalculan.
 */
export function parseStudyDraft(value: unknown): StudyDraft | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).filter((k) => k !== 'unverified');
  if (!keys.every((k) => (TOP_FIELDS as readonly string[]).includes(k))) {
    return null;
  }
  if (
    !TOP_FIELDS.every(
      (k) => keys.includes(k) || OPTIONAL_TOP_FIELDS.includes(k),
    )
  ) {
    return null;
  }

  const studyType = text(value.studyType, STUDY_LIMITS.studyType);
  const date = text(value.date, STUDY_LIMITS.date);
  const institution =
    value.institution === undefined
      ? ''
      : text(value.institution, STUDY_LIMITS.institution);
  const conclusion = text(value.conclusion, STUDY_LIMITS.conclusion);
  if (
    studyType === null ||
    date === null ||
    institution === null ||
    conclusion === null
  ) {
    return null;
  }
  if (
    !Array.isArray(value.results) ||
    value.results.length > STUDY_LIMITS.results
  ) {
    return null;
  }

  const results: StudyResult[] = [];
  for (const raw of value.results as unknown[]) {
    if (!isRecord(raw)) return null;
    const own = Object.fromEntries(
      Object.entries(raw).filter(([k]) => k !== 'unverified'),
    );
    if (!sameKeys(own, RESULT_FIELDS)) return null;
    const result = {} as StudyResult;
    for (const field of RESULT_FIELDS) {
      const v = text(own[field], STUDY_LIMITS[field]);
      if (v === null) return null;
      result[field] = v;
    }
    results.push(result);
  }
  return { studyType, date, institution, results, conclusion };
}

/** Aplica una transformación de texto a todos los campos (reidentificar). */
export function mapStudyDraft(
  draft: StudyDraft,
  fn: (text: string) => string,
): StudyDraft {
  return {
    studyType: fn(draft.studyType),
    date: fn(draft.date),
    institution: fn(draft.institution),
    conclusion: fn(draft.conclusion),
    results: draft.results.map((r) => ({
      analyte: fn(r.analyte),
      value: fn(r.value),
      unit: fn(r.unit),
      referenceRange: fn(r.referenceRange),
    })),
  };
}

export type StudyResultField = (typeof RESULT_FIELDS)[number];
export type StudyTopField = 'studyType' | 'date' | 'institution' | 'conclusion';

/** El borrador con lo que no figura tal cual en el texto del PDF. */
export interface ReviewedStudyDraft extends StudyDraft {
  /** Campos de arriba que no aparecen tal cual en el texto extraído. */
  unverified: StudyTopField[];
  results: (StudyResult & { unverified: StudyResultField[] })[];
}

/** Una letra o un número: lo que pega dos pedazos en una sola palabra. */
const GLUED = /[\p{L}\p{N}]/u;

/** Espacios juntos: el extractor de PDF corta líneas y pone espacios dobles. */
function squash(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Marca cada valor que no figura **tal cual** en el texto extraído del PDF
 * (sin contar espacios). Un valor marcado puede ser correcto (el modelo lo
 * reformateó) o inventado: el profesional lo compara con el PDF antes de firmar.
 * Un campo vacío no se marca.
 */
export function reviewStudyDraft(
  draft: StudyDraft,
  sourceText: string,
): ReviewedStudyDraft {
  const source = squash(sourceText);
  // Como palabra entera: "98" no figura en "98765".
  const missing = (value: string) => {
    const wanted = squash(value);
    if (wanted.length === 0) return false;
    for (
      let at = source.indexOf(wanted);
      at !== -1;
      at = source.indexOf(wanted, at + 1)
    ) {
      const before = source[at - 1] ?? ' ';
      const after = source[at + wanted.length] ?? ' ';
      if (!GLUED.test(before) || !GLUED.test(wanted[0])) {
        if (!GLUED.test(after) || !GLUED.test(wanted[wanted.length - 1])) {
          return false;
        }
      }
    }
    return true;
  };

  return {
    ...draft,
    unverified: (
      ['studyType', 'date', 'institution', 'conclusion'] as const
    ).filter((f) => missing(draft[f])),
    results: draft.results.map((r) => ({
      ...r,
      unverified: RESULT_FIELDS.filter((f) => missing(r[f])),
    })),
  };
}

/** Lee un borrador guardado con sus marcas. `null` si no es válido. */
export function parseReviewedStudyDraft(
  value: unknown,
): ReviewedStudyDraft | null {
  const draft = parseStudyDraft(value);
  if (!draft || !isRecord(value) || !Array.isArray(value.results)) return null;
  const flags = <T extends string>(raw: unknown, allowed: readonly T[]): T[] =>
    Array.isArray(raw)
      ? allowed.filter((field) => (raw as unknown[]).includes(field))
      : [];
  const rawResults = value.results as unknown[];
  return {
    ...draft,
    unverified: flags(value.unverified, [
      'studyType',
      'date',
      'institution',
      'conclusion',
    ] as const),
    results: draft.results.map((r, i) => ({
      ...r,
      unverified: flags(
        isRecord(rawResults[i]) ? rawResults[i].unverified : undefined,
        RESULT_FIELDS,
      ),
    })),
  };
}

/** Cuántos valores quedaron marcados. Sin datos: se puede auditar. */
export function countUnverified(draft: ReviewedStudyDraft): number {
  return (
    draft.unverified.length +
    draft.results.reduce((n, r) => n + r.unverified.length, 0)
  );
}

/** Lo que va a la HC: los cuatro campos del asiento (`ClinicalEntryContentDto`). */
export interface StudyEntryContent {
  reason: string;
  findings?: string;
}

/**
 * Traduce el estudio firmado a un asiento de la HC de tipo ESTUDIO: el motivo
 * dice qué estudio y de cuándo; la evolución lleva los resultados y la
 * conclusión, uno por renglón.
 */
export function renderStudyEntry(draft: StudyDraft): StudyEntryContent {
  const reason = `Estudio: ${draft.studyType}${draft.date ? ` (${draft.date})` : ''}${draft.institution ? ` · ${draft.institution}` : ''}`;
  const lines = draft.results.map((r) => {
    const value = [r.value, r.unit].filter(Boolean).join(' ');
    const range = r.referenceRange ? ` (ref.: ${r.referenceRange})` : '';
    return `- ${r.analyte}: ${value}${range}`;
  });
  if (draft.conclusion) {
    if (lines.length > 0) lines.push('');
    lines.push(`Conclusión: ${draft.conclusion}`);
  }
  const findings = lines.join('\n');
  return findings ? { reason, findings } : { reason };
}
