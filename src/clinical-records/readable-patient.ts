/**
 * Quién puede leer la HC de un paciente, sin dependencias de Nest: lo usan
 * `ClinicalRecordsService` y el pipeline de IA que corre en GitHub Actions.
 */
import type { Prisma } from '../../generated/prisma/client';

/**
 * Estados de turno que habilitan a un profesional a **leer** la HC del paciente
 * (ENG-60).
 *
 * **Lista de habilitados y no de excluidos**, y la diferencia importa:
 * `appointment_status` tiene seis valores y un `!== 'CANCELADO'` le abre la HC a
 * todo estado que se agregue después. Así, un valor nuevo empieza cerrado.
 *
 * Espeja `clinical_record_entries_select_assigned_professional`: si cambia uno,
 * tiene que cambiar el otro.
 *
 * **Es más chico que `ATTENDED_STATUSES`, y es deliberado.** `NO_ASISTIO`
 * habilita a escribir —"el paciente no vino" es un asiento legítimo— pero no a
 * leer la historia COMPLETA, con las entradas de todos los demás profesionales:
 * eso es una decisión de privacidad, y un paciente que no se presentó no la
 * habilita. La asimetría no deja a nadie encerrado, porque `assertCanReadFor`
 * admite además a quien firmó alguna entrada de esa historia.
 */
export const READABLE_APPOINTMENT_STATUSES = [
  'RESERVADO_SIN_PAGAR',
  'CONFIRMADO',
  'COMPLETADO',
] as const;

/**
 * La misma regla que `assertCanReadFor`, como filtro de Prisma sobre
 * `patients`: para poner la autorización en el WHERE de una consulta (el rol del
 * backend hace bypass de RLS). Si cambia una, tiene que cambiar la otra.
 */
export function readablePatientWhere(professionalId: string) {
  return {
    OR: [
      {
        appointments: {
          some: {
            professional_id: professionalId,
            status: { in: [...READABLE_APPOINTMENT_STATUSES] },
          },
        },
      },
      {
        clinical_record_entries: { some: { professional_id: professionalId } },
      },
    ],
  } satisfies Prisma.PatientWhereInput;
}
