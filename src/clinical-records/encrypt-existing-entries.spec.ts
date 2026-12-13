import { randomBytes } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { parseKeyring } from '../common/crypto/data-encryption';
import { encryptExistingEntries } from './encrypt-existing-entries';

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
});
