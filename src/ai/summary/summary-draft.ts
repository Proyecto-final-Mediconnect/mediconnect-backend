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

export interface SummaryDraft {
  /** Motivo de consulta. */
  reason: string;
  /** Evolución: lo que cuenta el paciente y lo que se observó. */
  findings: string;
  /** Diagnóstico o impresión diagnóstica. */
  diagnosis: string;
  /** Plan, indicaciones y controles. */
  plan: string;
}

/** Los topes de `ClinicalEntryContentDto`: si cambian allá, cambian acá. */
export const SUMMARY_FIELD_LIMITS: Readonly<
  Record<keyof SummaryDraft, number>
> = {
  reason: 2000,
  findings: 5000,
  diagnosis: 2000,
  plan: 5000,
};

export const SUMMARY_FIELDS = Object.keys(
  SUMMARY_FIELD_LIMITS,
) as (keyof SummaryDraft)[];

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
  },
  required: ['reason', 'findings', 'diagnosis', 'plan'],
  additionalProperties: false,
} as const;

/**
 * Valida lo que devolvió el modelo (o lo que hay guardado) contra la forma del
 * borrador. Recorta espacios. `null` si no es un borrador válido: campos de más
 * o de menos, algo que no es texto, o un campo que supera su tope (el modelo no
 * puede proponer algo que el formulario después no deje guardar).
 */
export function parseSummaryDraft(value: unknown): SummaryDraft | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== SUMMARY_FIELDS.length ||
    !SUMMARY_FIELDS.every((field) => keys.includes(field))
  ) {
    return null;
  }

  const draft = {} as SummaryDraft;
  for (const field of SUMMARY_FIELDS) {
    const raw = record[field];
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    if (text.length > SUMMARY_FIELD_LIMITS[field]) return null;
    draft[field] = text;
  }
  return draft;
}

/** Aplica una transformación de texto a los cuatro campos (reidentificar). */
export function mapSummaryDraft(
  draft: SummaryDraft,
  fn: (text: string) => string,
): SummaryDraft {
  return {
    reason: fn(draft.reason),
    findings: fn(draft.findings),
    diagnosis: fn(draft.diagnosis),
    plan: fn(draft.plan),
  };
}
