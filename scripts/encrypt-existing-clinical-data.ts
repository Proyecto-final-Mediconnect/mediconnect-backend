// ENG-263 — Cifra en el lugar las entradas de la HC que quedaron en claro antes
// de activar el cifrado (ENG-216). La lógica está en
// src/clinical-records/encrypt-existing-entries.ts.
//
// Procedimiento (ver README, "Cifrar la HC que quedó en claro"):
//   1. Backup de la base y `pnpm verify:integrity` (tiene que dar OK).
//   2. Dry run (no escribe nada, ni claves de paciente):
//        node --env-file=.env --import tsx scripts/encrypt-existing-clinical-data.ts
//   3. Aplicar:
//        node --env-file=.env --import tsx scripts/encrypt-existing-clinical-data.ts --apply
//   4. `pnpm verify:integrity` otra vez y abrir la HC de un paciente en web y mobile.
//
// Necesita DATA_ENCRYPTION_KEYS, la misma que usa el backend. Es idempotente y
// nunca imprime contenido ni claves.

import { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import {
  countPlaintextEntries,
  encryptExistingEntries,
} from '../src/clinical-records/encrypt-existing-entries';
import { PrismaService } from '../src/prisma/prisma.service';

const APPLY = process.argv.includes('--apply');

async function main(): Promise<number> {
  const prisma = new PrismaService();
  try {
    const cipher = ClinicalDataCipher.fromEnv(prisma);
    if (!cipher.enabled) {
      console.error('MAL Falta DATA_ENCRYPTION_KEYS.');
      return 1;
    }
    console.log(`Clave maestra activa: ${cipher.activeKid}`);

    const summary = await encryptExistingEntries(prisma, cipher, {
      apply: APPLY,
    });
    if (!APPLY) {
      console.log(
        `DRY RUN: hay ${summary.pending} entradas de HC en claro. Para cifrarlas: --apply`,
      );
      return 0;
    }

    const left = await countPlaintextEntries(prisma);
    console.log(
      `Cifradas: ${summary.encrypted} (de ${summary.patients} pacientes). Cambiadas por otro proceso en el medio: ${summary.skipped}. Quedan en claro: ${left}.`,
    );
    if (left > 0) {
      console.error('MAL Quedaron entradas en claro: volvé a correrlo.');
      return 1;
    }
    console.log(
      'OK Ninguna entrada de HC en claro. Corré pnpm verify:integrity.',
    );
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Sin el stack: ni claves ni contenido en los mensajes.
    console.error(`MAL ${(error as Error).name}: ${(error as Error).message}`);
    process.exitCode = 1;
  });
