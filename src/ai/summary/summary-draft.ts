/**
 * ENG-214 — Lo que propone la IA para la historia clínica (ADR-020, punto 5).
 *
 * Son los mismos cuatro campos del formulario de la evolución
 * (`ClinicalEntryContentDto`), con los mismos topes: el profesional revisa el
 * borrador en ese formulario y, si lo acepta, se guarda como cualquier entrada.
 * Así no hay una traducción entre "el formato de la IA" y "el formato de la HC"
 * que se pueda desalinear.
 *
 * El esquema SOAP del ADR entra en esos cuatro campos: el motivo; lo subjetivo y
 * lo objetivo en la evolución; la evaluación en el diagnóstico; y el plan con las
 * indicaciones.
 *
 * Sin dependencias: lo importa el pipeline que corre en GitHub Actions.
 */

/**
 * Un término que la transcripción trajo deformado y la IA corrigió en el texto
 * ("En abril" → enalapril). Se le muestra al profesional para que lo verifique;
 * no va a la historia clínica.
 */
export interface SummaryCorrection {
  /** Cómo vino en la transcripción. */
  heard: string;
  /** Cómo quedó escrito en el borrador. */
  meant: string;
}

/** Tope de correcciones y de largo de cada texto: es una lista corta de términos. */
export const MAX_CORRECTIONS = 20;
export const MAX_CORRECTION_LENGTH = 200;

export interface SummaryDraft {
  /** Motivo de consulta. */
  reason: string;
  /** Evolución: lo que cuenta el paciente y lo que se observó. */
  findings: string;
  /** Diagnóstico o impresión diagnóstica. */
  diagnosis: string;
  /** Plan, indicaciones y controles. */
  plan: string;
  /** Lo que la IA corrigió de la transcripción; vacío si nada. */
  corrections: SummaryCorrection[];
}

/** Los cuatro campos de texto: son los del formulario de la evolución. */
export type SummaryTextField = Exclude<keyof SummaryDraft, 'corrections'>;

/** Los topes de `ClinicalEntryContentDto`: si cambian allá, cambian acá. */
export const SUMMARY_FIELD_LIMITS: Readonly<Record<SummaryTextField, number>> =
  {
    reason: 2000,
    findings: 5000,
    diagnosis: 2000,
    plan: 5000,
  };

export const SUMMARY_FIELDS = Object.keys(
  SUMMARY_FIELD_LIMITS,
) as SummaryTextField[];

/**
 * El esquema que se le pide al modelo (salida estructurada). Todos los campos
 * son obligatorios: el que no aplica va vacío, nunca inventado.
 */
export const SUMMARY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    findings: { type: 'string' },
    diagnosis: { type: 'string' },
    plan: { type: 'string' },
    corrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          heard: { type: 'string' },
          meant: { type: 'string' },
        },
        required: ['heard', 'meant'],
        additionalProperties: false,
      },
    },
  },
  required: ['reason', 'findings', 'diagnosis', 'plan', 'corrections'],
  additionalProperties: false,
} as const;

/**
 * Valida lo que devolvió el modelo (o lo que hay guardado) contra la forma del
 * borrador. Recorta espacios. `null` si no es un borrador válido: campos de más
 * o de menos, algo que no es texto, o un campo que supera su tope (el modelo no
 * puede proponer algo que el formulario después no deje guardar).
 *
 * `corrections` puede faltar (los borradores guardados antes de que existiera):
 * queda vacía. De la lista se descartan las entradas vacías o demasiado largas
 * y se toman las primeras `MAX_CORRECTIONS`: es un aviso, no invalida el texto.
 */
export function parseSummaryDraft(value: unknown): SummaryDraft | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => key !== 'corrections');
  if (
    keys.length !== SUMMARY_FIELDS.length ||
    !SUMMARY_FIELDS.every((field) => keys.includes(field))
  ) {
    return null;
  }

  const corrections = parseCorrections(record.corrections);
  if (!corrections) return null;

  const draft = { corrections } as SummaryDraft;
  for (const field of SUMMARY_FIELDS) {
    const raw = record[field];
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    if (text.length > SUMMARY_FIELD_LIMITS[field]) return null;
    draft[field] = text;
  }
  return draft;
}

function parseCorrections(value: unknown): SummaryCorrection[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const corrections: SummaryCorrection[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const { heard, meant } = item as Record<string, unknown>;
    if (typeof heard !== 'string' || typeof meant !== 'string') return null;
    const correction = { heard: heard.trim(), meant: meant.trim() };
    const fits = (text: string) =>
      text !== '' && text.length <= MAX_CORRECTION_LENGTH;
    if (fits(correction.heard) && fits(correction.meant)) {
      corrections.push(correction);
    }
  }
  return corrections.slice(0, MAX_CORRECTIONS);
}

/** Aplica una transformación a todo el texto del borrador (reidentificar). */
export function mapSummaryDraft(
  draft: SummaryDraft,
  fn: (text: string) => string,
): SummaryDraft {
  return {
    reason: fn(draft.reason),
    findings: fn(draft.findings),
    diagnosis: fn(draft.diagnosis),
    plan: fn(draft.plan),
    corrections: draft.corrections.map(({ heard, meant }) => ({
      heard: fn(heard),
      meant: fn(meant),
    })),
  };
}
