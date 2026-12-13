import { isDeepStrictEqual } from 'node:util';
import type { PrismaService } from '../prisma/prisma.service';
import type {
  ClinicalDataCipher,
  PatientOpener,
} from '../common/crypto/clinical-data-cipher';
import { clinicalContentAt } from '../common/crypto/data-encryption';

/**
 * Queda en `audit_logs`, una por entrada cifrada, en la misma transacción que el
 * UPDATE: si la corrida se corta, cada entrada cifrada ya tiene su fila.
 */
export const CLINICAL_RECORD_ENCRYPTED_AT_REST =
  'CLINICAL_RECORD_ENCRYPTED_AT_REST';

const BATCH = 200;

export interface EncryptExistingSummary {
  /** Entradas en claro que había al empezar (en dry run, las que se cifrarían). */
  pending: number;
  encrypted: number;
  /** Cambiaron entre la lectura y el UPDATE (otra corrida): no se tocaron. */
  skipped: number;
  /** Pacientes con alguna entrada cifrada en esta corrida. */
  patients: number;
}

interface PlainRow {
  id: string;
  patient_id: string;
  content: unknown;
}

/**
 * ENG-263 — Cifra en el lugar las entradas de la HC que quedaron en claro antes
 * de ENG-216.
 *
 * - **Idempotente:** solo lee las que no son un sobre `$enc`, y el UPDATE
 *   repite esa condición. Correrlo dos veces no cifra dos veces.
 * - **Sin `apply` no escribe nada**: ni entradas ni claves de paciente.
 * - Antes de escribir, abre lo que acaba de cifrar y lo compara con el
 *   original: si no da igual, corta sin tocar esa fila.
 * - El hash de la cadena no cambia (se calcula sobre el contenido en claro) y
 *   el trigger append-only solo deja pasar este cambio con
 *   `mediconnect.encrypt_existing` (migración ENG-263).
 * - La fila de auditoría de cada entrada se escribe en la misma transacción
 *   que su UPDATE: no hay entrada cifrada sin rastro (Ley 26.529), aunque la
 *   corrida se corte a la mitad.
 * - Nunca imprime contenido ni claves.
 */
export async function encryptExistingEntries(
  prisma: PrismaService,
  cipher: ClinicalDataCipher,
  { apply }: { apply: boolean },
): Promise<EncryptExistingSummary> {
  if (!cipher.enabled) {
    throw new Error('Falta DATA_ENCRYPTION_KEYS: no hay con qué cifrar.');
  }

  const summary: EncryptExistingSummary = {
    pending: 0,
    encrypted: 0,
    skipped: 0,
    patients: 0,
  };
  const patients = new Set<string>();
  const openers = new Map<string, PatientOpener>();

  let cursor = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows = await prisma.$queryRaw<PlainRow[]>`
      select id, patient_id, content
        from public.clinical_record_entries
       where not (jsonb_typeof(content) = 'object' and content ? '$enc')
         and id > ${cursor}::uuid
       order by id
       limit ${BATCH}`;
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    summary.pending += rows.length;
    if (!apply) continue;

    for (const row of rows) {
      const at = clinicalContentAt(row.id);
      const sealed = await cipher.sealJson(row.patient_id, at, row.content);

      // La DEK ya existe (la creó `sealJson`): el opener se arma una vez.
      let openValue = openers.get(row.patient_id);
      if (!openValue) {
        openValue = await cipher.openerFor(row.patient_id);
        openers.set(row.patient_id, openValue);
      }
      if (!isDeepStrictEqual(openValue(at, sealed), row.content)) {
        throw new Error(
          `El cifrado de la entrada ${row.id} no vuelve al original: no se escribió nada para esa entrada.`,
        );
      }

      const updated = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`select set_config('mediconnect.encrypt_existing', 'on', true)`;
        const count = await tx.$executeRaw`
          update public.clinical_record_entries
             set content = ${JSON.stringify(sealed)}::jsonb
           where id = ${row.id}::uuid
             and not (jsonb_typeof(content) = 'object' and content ? '$enc')`;
        if (count === 1) {
          await tx.auditLog.create({
            data: {
              actor_id: null,
              action: CLINICAL_RECORD_ENCRYPTED_AT_REST,
              resource_type: 'patients',
              resource_id: row.patient_id,
              metadata: { entry_id: row.id },
            },
          });
        }
        return count;
      });
      if (updated === 1) {
        summary.encrypted += 1;
        patients.add(row.patient_id);
      } else {
        summary.skipped += 1;
      }
    }
  }

  summary.patients = patients.size;
  return summary;
}

/** Cuántas entradas siguen en claro. Es el conteo que tiene que dar 0. */
export async function countPlaintextEntries(
  prisma: PrismaService,
): Promise<number> {
  const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`
    select count(*) as count
      from public.clinical_record_entries
     where not (jsonb_typeof(content) = 'object' and content ? '$enc')`;
  return Number(count);
}
