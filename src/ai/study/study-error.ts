/**
 * Los errores del borrador de HC a partir de un estudio en PDF.
 *
 * El código se guarda en `study_ai_drafts.last_error` y es lo único que ve el
 * profesional: nunca un mensaje del proveedor ni contenido del estudio.
 *
 * Sin dependencias: lo importa el pipeline que corre en GitHub Actions.
 */

export const STUDY_ERROR_CODES = [
  /** El PDF no tiene texto (un escaneo). No hay OCR. */
  'SIN_TEXTO',
  /** El archivo no es un PDF que se pueda abrir. */
  'PDF_ILEGIBLE',
  /** El archivo no coincide con el SHA-256 que se guardó al subirlo. */
  'ARCHIVO_ALTERADO',
  /** Ni el DNI ni el nombre del estudio son los del paciente (o hay otro DNI). */
  'PACIENTE_NO_COINCIDE',
  /** Quedó un dato conocido a la vista después de seudonimizar: no se mandó nada. */
  'SEUDONIMIZACION_FALLO',
  /** El texto tapado ya no es el que confirmó el profesional: no se mandó nada. */
  'TEXTO_CAMBIO',
  /** El documento se retiró o el profesional perdió el permiso sobre la HC. */
  'SIN_ACCESO',
  /**
   * El paciente no consintió (o el texto del consentimiento cambió y todavía no
   * lo volvió a aceptar): no se procesó nada (ENG-269).
   */
  'SIN_CONSENTIMIENTO',
  /** El proveedor falló. */
  'EXTRACCION_FALLO',
  /** El modelo se negó (`stop_reason: refusal`). */
  'EXTRACCION_RECHAZADA',
  /** El modelo devolvió algo que no respeta el esquema. */
  'EXTRACCION_INVALIDA',
  /** Cualquier otra cosa (la base, el storage, un bug). */
  'INTERNO',
] as const;

export type StudyErrorCode = (typeof STUDY_ERROR_CODES)[number];

export class StudyPipelineError extends Error {
  constructor(
    readonly code: StudyErrorCode,
    /** Si vale la pena reintentar solo. Si no, queda en ERROR. */
    readonly retryable: boolean,
    /** Para el log. Nunca con contenido del estudio. */
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'StudyPipelineError';
  }
}

/**
 * Los que el profesional puede volver a intentar: dependen del proveedor, de la
 * base o de que el paciente vuelva a dar su consentimiento (`retry` lo exige).
 */
export const STUDY_RETRYABLE_BY_PROFESSIONAL: ReadonlySet<StudyErrorCode> =
  new Set<StudyErrorCode>([
    'SIN_CONSENTIMIENTO',
    'EXTRACCION_FALLO',
    'EXTRACCION_RECHAZADA',
    'EXTRACCION_INVALIDA',
    'INTERNO',
  ]);
