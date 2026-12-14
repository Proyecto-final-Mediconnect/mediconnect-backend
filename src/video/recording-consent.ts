import type { PrismaService } from '../prisma/prisma.service';

/**
 * ENG-125 — Consentimiento para grabar el audio de una consulta (ADR-020,
 * punto 1): por turno, opcional y revocable hasta que empieza la consulta.
 *
 * Queda en `audit_logs`, que es append-only: cada decisión es una fila nueva y
 * vale la última. Si el texto cambia hay que subir la versión, y lo aceptado con
 * una versión anterior deja de valer.
 *
 * 2026-12-13 (ENG-268): suma que el profesional también graba la voz del
 * paciente, de respaldo.
 */
export const RECORDING_CONSENT_VERSION = '2026-12-13';

export const RECORDING_CONSENT_TEXT = [
  'Si aceptás, se graba el audio de esta consulta (no el video) para transcribirlo y armar un borrador de resumen clínico, que el profesional revisa antes de guardarlo en tu historia clínica.',
  'Tu voz se graba desde tu dispositivo y también desde la computadora del profesional, tal como le llega por la llamada. Así queda registrada aunque entres desde la app o desde un celular que no pueda grabar. Se usa una sola de las dos.',
  'El audio se guarda cifrado en Supabase (Brasil) y lo transcribe OpenAI (Estados Unidos). El resumen lo genera Anthropic (Estados Unidos) a partir del texto, sin tu nombre ni tus datos identificatorios.',
  'El audio se borra apenas se transcribe, o a las 72 horas si el proceso falla. La transcripción se borra 30 días después de que el profesional valide o descarte el resumen.',
  'Es opcional: si no aceptás, la consulta se hace igual, sin grabar. Podés cambiar tu decisión hasta que empiece la consulta.',
];

export const CONSENT_GRANTED_ACTION = 'RECORDING_CONSENT_GRANTED';
export const CONSENT_DECLINED_ACTION = 'RECORDING_CONSENT_DECLINED';

export type ConsentStatus = 'GRANTED' | 'DECLINED' | 'PENDING';

/** La última decisión sobre el texto vigente. */
export async function readConsent(
  prisma: PrismaService,
  appointmentId: string,
): Promise<ConsentStatus> {
  const last = await prisma.auditLog.findFirst({
    where: {
      resource_id: appointmentId,
      action: { in: [CONSENT_GRANTED_ACTION, CONSENT_DECLINED_ACTION] },
    },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    select: { action: true, metadata: true },
  });
  const version = (last?.metadata as { version?: string } | null)?.version;
  if (!last || version !== RECORDING_CONSENT_VERSION) return 'PENDING';
  return last.action === CONSENT_GRANTED_ACTION ? 'GRANTED' : 'DECLINED';
}
