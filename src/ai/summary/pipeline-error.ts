/**
 * ENG-214 — Los errores del pipeline de IA (ADR-020, punto 10: nada se pierde en
 * silencio).
 *
 * El código se guarda en `consultation_summaries.last_error` y es lo único que
 * ve el profesional del error: nunca va un mensaje del proveedor ni contenido de
 * la consulta.
 */

export const PIPELINE_ERROR_CODES = [
  /** La consulta no tiene fragmentos de audio. */
  'SIN_AUDIO',
  /** Se transcribió y no hay nada dicho (micrófono silenciado, audio vacío). */
  'AUDIO_VACIO',
  /** El proveedor de transcripción falló. */
  'TRANSCRIPCION_FALLO',
  /** Quedó un identificador después de seudonimizar: no se mandó nada. */
  'SEUDONIMIZACION_FALLO',
  /** El proveedor del resumen falló. */
  'RESUMEN_FALLO',
  /** El modelo se negó a resumir (`stop_reason: refusal`). */
  'RESUMEN_RECHAZADO',
  /** El modelo devolvió algo que no es un borrador válido. */
  'RESUMEN_INVALIDO',
  /** Cualquier otra cosa (la base, el storage, un bug). */
  'INTERNO',
] as const;

export type PipelineErrorCode = (typeof PIPELINE_ERROR_CODES)[number];

export class PipelineError extends Error {
  constructor(
    readonly code: PipelineErrorCode,
    /** Si vale la pena reintentar solo. Si no, queda en ERROR para el profesional. */
    readonly retryable: boolean,
    /** Para el log. Nunca con contenido de la consulta. */
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PipelineError';
  }
}

/** Cuántas veces se intenta solo antes de dejarlo en ERROR. */
export const MAX_PIPELINE_ATTEMPTS = 5;

/** Espera antes del intento `attempt` (1 = el primer reintento): 5, 10, 20, 40 min. */
export function retryDelayMs(attempt: number): number {
  return 5 * 60_000 * 2 ** Math.max(0, attempt - 1);
}
