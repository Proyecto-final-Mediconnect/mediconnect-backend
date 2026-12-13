import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '../generated/prisma';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { SupabaseService } from '../src/supabase/supabase.service';
import { ClinicalRecordsService } from '../src/clinical-records/clinical-records.service';
import {
  CLINICAL_RECORD_ENCRYPTED_AT_REST,
  encryptExistingEntries,
} from '../src/clinical-records/encrypt-existing-entries';
import { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import {
  clinicalContentAt,
  parseKeyring,
} from '../src/common/crypto/data-encryption';
import { IntegrityService } from '../src/integrity/integrity.service';
import type { IntegrityAlerter } from '../src/integrity/integrity-alerter';

/**
 * ENG-263 — Cifrar en el lugar la HC que quedó en claro, contra Postgres real:
 * que lo que queda en la base esté cifrado, que la cadena y el job de
 * integridad sigan dando OK, que sea idempotente, que el dry run no escriba, y
 * que el trigger append-only deje pasar solo este cambio.
 *
 * Todos los datos son sintéticos.
 */

const prisma = new PrismaClient();
const db = prisma as unknown as PrismaService;
const PROFESSIONAL = '88888888-8888-4888-8888-888888882630';
const createdPatients: string[] = [];

const keyring = parseKeyring(`k1:${randomBytes(32).toString('base64')}`);
const encrypted = new ClinicalDataCipher(db, keyring);
const plain = new ClinicalDataCipher(db, null);

const noPostgrest = {
  getClientForToken: () => {
    throw new Error('este spec no usa PostgREST');
  },
} as unknown as SupabaseService;

const silentAlerter: IntegrityAlerter = {
  inconsistencyDetected: () => Promise.resolve(true),
  runFailed: () => Promise.resolve(true),
  anchorPublished: () => Promise.resolve(true),
};

const records = (cipher: ClinicalDataCipher) =>
  new ClinicalRecordsService(db, noPostgrest, cipher);

const MIGRATION = join(
  __dirname,
  '..',
  'prisma',
  'migrations',
  '20261213120000_eng263_cifrar_hc_existente',
  'migration.sql',
);

async function installAppendOnlyTrigger() {
  for (const statement of readFileSync(MIGRATION, 'utf8').split(
    /^--;;[ \t]*\r?$/m,
  )) {
    const sql = statement.trim();
    if (sql.length > 0) await prisma.$executeRawUnsafe(sql);
  }
  await prisma.$executeRawUnsafe(
    'drop trigger if exists clinical_record_entries_no_mutation on public.clinical_record_entries',
  );
  await prisma.$executeRawUnsafe(
    `create trigger clinical_record_entries_no_mutation
       before update or delete on public.clinical_record_entries
       for each row execute function clinical_record_entries_block_mutation()`,
  );
}

async function dropAppendOnlyTrigger() {
  await prisma.$executeRawUnsafe(
    'drop trigger if exists clinical_record_entries_no_mutation on public.clinical_record_entries',
  );
}

async function createPatientWithPlainHistory(): Promise<string> {
  const id = randomUUID();
  await prisma.profile.create({
    data: { id, email: `cifrar-hc-${id}@test.local`, role: 'PACIENTE' },
  });
  await prisma.patient.create({
    data: { profile_id: id, first_name: 'Test', last_name: 'Cifrar' },
  });
  createdPatients.push(id);
  // Como antes de ENG-216: el backend sin DATA_ENCRYPTION_KEYS.
  for (const summary of ['Primera consulta', 'Control']) {
    await records(plain).append({
      patientId: id,
      professionalId: PROFESSIONAL,
      entryType: 'CONSULTA',
      fhirResourceType: 'ClinicalImpression',
      content: {
        resourceType: 'ClinicalImpression',
        status: 'completed',
        summary,
        note: [{ text: 'Alergia a la penicilina.' }],
      },
    });
  }
  return id;
}

function rawEntries(patientId: string) {
  return prisma.clinicalRecordEntry.findMany({
    where: { patient_id: patientId },
    orderBy: { sequence_number: 'asc' },
    select: { id: true, content: true, content_hash: true },
  });
}

/** El SQLSTATE de un error de Postgres que trae Prisma. */
async function sqlState(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'OK';
  } catch (error) {
    const text = String((error as Error).message);
    return text.includes('42501') || text.includes('append-only')
      ? '42501'
      : text;
  }
}

describe('Cifrar la HC que quedó en claro (integration)', () => {
  beforeAll(async () => {
    await prisma.profile.create({
      data: {
        id: PROFESSIONAL,
        email: `pro-${PROFESSIONAL}@test.local`,
        role: 'PROFESIONAL',
      },
    });
    await prisma.professional.create({
      data: {
        profile_id: PROFESSIONAL,
        first_name: 'Test',
        last_name: 'Cifrar',
        license_number: 'MP-ENG263',
      },
    });
  }, 60_000);

  afterEach(async () => {
    await dropAppendOnlyTrigger();
    if (createdPatients.length === 0) return;
    const ids = { in: [...createdPatients] };
    await prisma.auditLog.deleteMany({ where: { resource_id: ids } });
    await prisma.chainHeadSnapshot.deleteMany({ where: { patient_id: ids } });
    await prisma.clinicalRecordEntry.deleteMany({ where: { patient_id: ids } });
    await prisma.patientDataKey.deleteMany({ where: { patient_id: ids } });
    await prisma.patient.deleteMany({ where: { profile_id: ids } });
    await prisma.profile.deleteMany({ where: { id: ids } });
    createdPatients.length = 0;
  });

  afterAll(async () => {
    await prisma.integrityCheck.deleteMany();
    await prisma.professional.deleteMany({
      where: { profile_id: PROFESSIONAL },
    });
    await prisma.profile.deleteMany({ where: { id: PROFESSIONAL } });
    await prisma.$disconnect();
  });

  it('test_should_encrypt_plaintext_entries_given_existing_records', async () => {
    const patientId = await createPatientWithPlainHistory();
    const before = await rawEntries(patientId);

    // Con el trigger append-only puesto, como en producción.
    await installAppendOnlyTrigger();
    const summary = await encryptExistingEntries(db, encrypted, {
      apply: true,
    });

    expect(summary.encrypted).toBeGreaterThanOrEqual(2);
    const after = await rawEntries(patientId);
    for (const [i, row] of after.entries()) {
      expect(Object.keys(row.content as object)).toEqual(['$enc']);
      expect(row.content_hash).toBe(before[i].content_hash);
    }
    // Se lee igual que antes.
    const openValue = await encrypted.openerFor(patientId);
    expect(
      after.map((row) => openValue(clinicalContentAt(row.id), row.content)),
    ).toEqual(before.map((row) => row.content));
    await expect(
      prisma.auditLog.findMany({
        where: {
          resource_id: patientId,
          action: CLINICAL_RECORD_ENCRYPTED_AT_REST,
        },
        select: { metadata: true },
      }),
    ).resolves.toEqual(
      expect.arrayContaining(
        after.map((row) => ({ metadata: { entry_id: row.id } })),
      ),
    );
    await expect(
      prisma.auditLog.count({
        where: {
          resource_id: patientId,
          action: CLINICAL_RECORD_ENCRYPTED_AT_REST,
        },
      }),
    ).resolves.toBe(2);
  });

  it('test_should_keep_security_definer_and_search_path_given_migration', async () => {
    // Regresión (review de #193): `create or replace` sin repetir los atributos
    // deshacía el endurecimiento de ENG-126.
    await installAppendOnlyTrigger();

    const [fn] = await prisma.$queryRaw<
      { prosecdef: boolean; proconfig: string[] | null }[]
    >`
      select prosecdef, proconfig
        from pg_proc
       where oid = 'public.clinical_record_entries_block_mutation()'::regprocedure`;

    expect(fn.prosecdef).toBe(true);
    expect(fn.proconfig).toEqual(['search_path=public, pg_temp']);
  });

  it('test_should_leave_audit_for_each_encrypted_entry_given_run_cut_midway', async () => {
    // Regresión (review de #193): si la corrida se cortaba, lo ya cifrado
    // quedaba sin fila en audit_logs.
    const patientId = await createPatientWithPlainHistory();
    await installAppendOnlyTrigger();
    let calls = 0;
    const failing = Object.create(encrypted) as ClinicalDataCipher;
    failing.sealJson = (
      ...args: Parameters<ClinicalDataCipher['sealJson']>
    ) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error('se cortó'));
      return encrypted.sealJson(...args);
    };

    await expect(
      encryptExistingEntries(db, failing, { apply: true }),
    ).rejects.toThrow('se cortó');

    const sealedIds = (await rawEntries(patientId))
      .filter((row) => Object.keys(row.content as object).includes('$enc'))
      .map((row) => row.id);
    const audited = await prisma.auditLog.findMany({
      where: {
        resource_id: patientId,
        action: CLINICAL_RECORD_ENCRYPTED_AT_REST,
      },
      select: { metadata: true },
    });
    expect(
      audited
        .map((row) => (row.metadata as { entry_id: string }).entry_id)
        .sort(),
    ).toEqual([...sealedIds].sort());
  });

  it('test_should_skip_already_encrypted_entries_given_second_run', async () => {
    const patientId = await createPatientWithPlainHistory();
    await encryptExistingEntries(db, encrypted, { apply: true });
    const first = await rawEntries(patientId);

    const second = await encryptExistingEntries(db, encrypted, {
      apply: true,
    });

    expect(await rawEntries(patientId)).toEqual(first);
    expect(second.encrypted).toBe(0);
  });

  it('test_should_not_write_given_dry_run', async () => {
    const patientId = await createPatientWithPlainHistory();
    const before = await rawEntries(patientId);

    const summary = await encryptExistingEntries(db, encrypted, {
      apply: false,
    });

    expect(summary.pending).toBeGreaterThanOrEqual(2);
    expect(await rawEntries(patientId)).toEqual(before);
    await expect(
      prisma.patientDataKey.count({ where: { patient_id: patientId } }),
    ).resolves.toBe(0);
  });

  it('test_should_keep_integrity_check_passing_given_encrypted_entries', async () => {
    const patientId = await createPatientWithPlainHistory();
    await expect(
      records(encrypted).verifyPatientChain(patientId),
    ).resolves.toMatchObject({ valid: true, entries: 2 });

    await encryptExistingEntries(db, encrypted, { apply: true });

    await expect(
      records(encrypted).verifyPatientChain(patientId),
    ).resolves.toMatchObject({ valid: true, entries: 2 });
    const result = await new IntegrityService(
      db,
      silentAlerter,
      encrypted,
    ).run();
    expect(result.failures.filter((f) => f.patientId === patientId)).toEqual(
      [],
    );
  });

  it('test_should_block_any_other_update_given_append_only_trigger', async () => {
    const patientId = await createPatientWithPlainHistory();
    const [entry] = await rawEntries(patientId);
    await installAppendOnlyTrigger();

    // Sin pedirlo en la sesión: bloqueado aunque sea cifrar.
    const sealed = { $enc: 'v1.cualquiera' };
    await expect(
      sqlState(prisma.$executeRaw`
        update clinical_record_entries set content = ${JSON.stringify(sealed)}::jsonb
        where id = ${entry.id}::uuid`),
    ).resolves.toBe('42501');

    const withSession = (sql: (tx: PrismaClient) => Promise<unknown>) =>
      sqlState(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`select set_config('mediconnect.encrypt_existing', 'on', true)`;
          await sql(tx as unknown as PrismaClient);
        }),
      );

    // Pidiéndolo, pero cambiando otra columna: bloqueado.
    await expect(
      withSession(
        (tx) => tx.$executeRaw`
          update clinical_record_entries
             set content = ${JSON.stringify(sealed)}::jsonb, content_hash = repeat('0', 64)
           where id = ${entry.id}::uuid`,
      ),
    ).resolves.toBe('42501');

    // De claro a claro (editar el contenido): bloqueado.
    await expect(
      withSession(
        (tx) => tx.$executeRaw`
          update clinical_record_entries set content = '{"summary":"otra cosa"}'::jsonb
           where id = ${entry.id}::uuid`,
      ),
    ).resolves.toBe('42501');

    // Borrar: bloqueado.
    await expect(
      withSession(
        (tx) =>
          tx.$executeRaw`delete from clinical_record_entries where id = ${entry.id}::uuid`,
      ),
    ).resolves.toBe('42501');

    // De cifrado a claro: bloqueado.
    await encryptExistingEntries(db, encrypted, { apply: true });
    await expect(
      withSession(
        (tx) => tx.$executeRaw`
          update clinical_record_entries set content = '{"summary":"Primera consulta"}'::jsonb
           where id = ${entry.id}::uuid`,
      ),
    ).resolves.toBe('42501');
  });
});
