import type { PrismaService } from '../prisma/prisma.service';

/**
 * ENG-269 — Consentimiento del paciente para que sus estudios en PDF se
 * procesen con IA (ADR-030). Mismo diseño que el de grabación
 * (`src/video/recording-consent.ts`):
 *
 * - Queda en `audit_logs`, que es append-only: cada decisión es una fila nueva
 *   (`resource_id` = el paciente) y vale la última.
 * - Si el texto cambia hay que subir la versión, y lo aceptado con una versión
 *   anterior deja de valer (vuelve a quedar pendiente).
 *
 * A diferencia del de grabación, que es por turno, este es uno por paciente y
 * vale para todos sus PDF: lo da o lo retira desde Privacidad, cuando quiera.
 *
 * Sin dependencias de Nest: lo usa también el pipeline que corre en GitHub
 * Actions (`PrismaStudyStore.stillAllowed`).
 */
export const STUDY_CONSENT_VERSION = '2026-12-14';

export const STUDY_CONSENT_TEXT = [
  'Si aceptás, los profesionales que te atienden pueden pedir que una inteligencia artificial lea los estudios en PDF que subís y les arme un borrador con los resultados, para no tener que copiarlos a mano.',
  'Antes de enviarlo se sacan tu nombre, tu DNI y tus otros datos identificatorios, y el profesional revisa el texto. Lo procesa Anthropic, en Estados Unidos, un país sin un nivel de protección de datos adecuado según la Ley 25.326 (art. 12).',
  'El borrador no es un diagnóstico: el profesional lo compara con el PDF y lo corrige, y solo pasa a tu historia clínica si lo firma. El texto que se sacó del PDF y el borrador se borran cuando el profesional lo firma o lo descarta, o a los 30 días si queda sin terminar.',
  'Es opcional: si no aceptás, tus estudios se ven igual que siempre. Podés retirar tu consentimiento cuando quieras desde Privacidad; los borradores que no se firmaron se descartan, y lo que ya se firmó queda en tu historia clínica (Ley 26.529).',
];

export const STUDY_CONSENT_GRANTED_ACTION = 'AI_STUDY_CONSENT_GRANTED';
export const STUDY_CONSENT_DECLINED_ACTION = 'AI_STUDY_CONSENT_DECLINED';

export type StudyConsentStatus = 'GRANTED' | 'DECLINED' | 'PENDING';

/** La última decisión del paciente sobre el texto vigente. */
export async function readStudyConsent(
  prisma: Pick<PrismaService, 'auditLog'>,
  patientId: string,
): Promise<StudyConsentStatus> {
  const last = await prisma.auditLog.findFirst({
    where: {
      resource_id: patientId,
      action: {
        in: [STUDY_CONSENT_GRANTED_ACTION, STUDY_CONSENT_DECLINED_ACTION],
      },
    },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    select: { action: true, metadata: true },
  });
  const version = (last?.metadata as { version?: string } | null)?.version;
  if (!last || version !== STUDY_CONSENT_VERSION) return 'PENDING';
  return last.action === STUDY_CONSENT_GRANTED_ACTION ? 'GRANTED' : 'DECLINED';
}
