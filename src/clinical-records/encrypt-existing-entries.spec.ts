import { randomBytes } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { parseKeyring } from '../common/crypto/data-encryption';
import {
  CLINICAL_RECORD_ENCRYPTED_AT_REST,
  encryptExistingEntries,
} from './encrypt-existing-entries';

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  patient_id: '22222222-2222-4222-8222-222222222222',
  content: { summary: 'Control' },
};

function fakePrisma() {
  return {
    $queryRaw: jest.fn().mockResolvedValueOnce([ROW]).mockResolvedValueOnce([]),
    $transaction: jest.fn(),
    auditLog: { create: jest.fn() },
    patientDataKey: {
      findUnique: jest.fn().mockResolvedValue(null),
      createMany: jest.fn(),
    },
  };
}

describe('encryptExistingEntries (ENG-263)', () => {
  it('test_should_refuse_given_no_encryption_key', async () => {
    const prisma = fakePrisma();
    const cipher = new ClinicalDataCipher(
      prisma as unknown as PrismaService,
      null,
    );

    await expect(
      encryptExistingEntries(prisma as unknown as PrismaService, cipher, {
        apply: true,
      }),
    ).rejects.toThrow('DATA_ENCRYPTION_KEYS');
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('test_should_only_count_given_dry_run', async () => {
    const prisma = fakePrisma();
    const cipher = new ClinicalDataCipher(
      prisma as unknown as PrismaService,
      parseKeyring(`k1:${randomBytes(32).toString('base64')}`),
    );

    const summary = await encryptExistingEntries(
      prisma as unknown as PrismaService,
      cipher,
      { apply: false },
    );

    expect(summary).toEqual({
      pending: 1,
      encrypted: 0,
      skipped: 0,
      patients: 0,
    });
    // Ni la entrada ni la clave del paciente.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.patientDataKey.createMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('test_should_audit_each_entry_in_its_update_transaction_given_run_cut_midway', async () => {
    // Regresión (review de #193): la auditoría se escribía al final, desde un
    // Map en memoria. Si la corrida se cortaba, lo ya cifrado quedaba sin fila.
    const second = { ...ROW, id: '33333333-3333-4333-8333-333333333333' };
    const keys = new Map<string, unknown>();
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      auditLog: { create: jest.fn() },
    };
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValueOnce([ROW, second]),
      $transaction: jest
        .fn()
        .mockImplementationOnce((fn: (t: typeof tx) => unknown) => fn(tx))
        .mockRejectedValueOnce(new Error('se cortó la conexión')),
      auditLog: { create: jest.fn() },
      patientDataKey: {
        findUnique: jest.fn(
          ({ where }: { where: { patient_id: string } }) =>
            keys.get(where.patient_id) ?? null,
        ),
        createMany: jest.fn(({ data }: { data: { patient_id: string }[] }) => {
          for (const row of data) keys.set(row.patient_id, row);
        }),
      },
    };
    const cipher = new ClinicalDataCipher(
      prisma as unknown as PrismaService,
      parseKeyring(`k1:${randomBytes(32).toString('base64')}`),
    );

    await expect(
      encryptExistingEntries(prisma as unknown as PrismaService, cipher, {
        apply: true,
      }),
    ).rejects.toThrow('se cortó la conexión');

    // La entrada que llegó a cifrarse tiene su fila, escrita en la transacción.
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: {
        actor_id: null,
        action: CLINICAL_RECORD_ENCRYPTED_AT_REST,
        resource_type: 'patients',
        resource_id: ROW.patient_id,
        metadata: { entry_id: ROW.id },
      },
    });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('test_should_not_audit_given_entry_changed_before_update', async () => {
    const keys = new Map<string, unknown>();
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      auditLog: { create: jest.fn() },
    };
    const prisma = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([ROW])
        .mockResolvedValueOnce([]),
      $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
      auditLog: { create: jest.fn() },
      patientDataKey: {
        findUnique: jest.fn(
          ({ where }: { where: { patient_id: string } }) =>
            keys.get(where.patient_id) ?? null,
        ),
        createMany: jest.fn(({ data }: { data: { patient_id: string }[] }) => {
          for (const row of data) keys.set(row.patient_id, row);
        }),
      },
    };
    const cipher = new ClinicalDataCipher(
      prisma as unknown as PrismaService,
      parseKeyring(`k1:${randomBytes(32).toString('base64')}`),
    );

    const summary = await encryptExistingEntries(
      prisma as unknown as PrismaService,
      cipher,
      { apply: true },
    );

    expect(summary).toMatchObject({ encrypted: 0, skipped: 1, patients: 0 });
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });
});
