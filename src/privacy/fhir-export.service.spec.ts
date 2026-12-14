import { ForbiddenException } from '@nestjs/common';
import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { clinicalContentAt } from '../common/crypto/data-encryption';
import type { PrismaService } from '../prisma/prisma.service';
import { FhirExportService } from './fhir-export.service';

const PACIENTE = '11111111-1111-4111-8111-111111111111';
const PROFESIONAL = '22222222-2222-4222-8222-222222222222';
const ASIENTO = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-13T15:00:00.000Z');

describe('FhirExportService (ENG-265)', () => {
  let patientFindUnique: jest.Mock;
  let entryFindMany: jest.Mock;
  let documentFindMany: jest.Mock;
  let opener: jest.Mock;
  let service: FhirExportService;

  beforeEach(() => {
    patientFindUnique = jest.fn().mockResolvedValue({
      profile_id: PACIENTE,
      first_name: 'Ana',
      last_name: 'Gómez',
      birth_date: null,
      sex: null,
      dni: null,
      phone: null,
      address: null,
      blood_type: null,
      allergies: null,
      medications: null,
      conditions: null,
      emergency_contact: null,
    });
    entryFindMany = jest.fn().mockResolvedValue([
      {
        id: ASIENTO,
        content: { $enc: 'cifrado' },
        professional: {
          profile_id: PROFESIONAL,
          first_name: 'Valeria',
          last_name: 'Ocampo',
          license_number: 'MP 1234',
          license_jurisdiction: null,
        },
      },
    ]);
    documentFindMany = jest.fn().mockResolvedValue([]);
    opener = jest.fn().mockReturnValue({
      resourceType: 'ClinicalImpression',
      status: 'completed',
      subject: { reference: `Patient/${PACIENTE}` },
      performer: { reference: `Practitioner/${PROFESIONAL}` },
      description: 'Control',
    });
    const prisma = {
      patient: { findUnique: patientFindUnique },
      clinicalRecordEntry: { findMany: entryFindMany },
      patientDocument: { findMany: documentFindMany },
    } as unknown as PrismaService;
    const cipher = {
      openerFor: jest.fn().mockResolvedValue(opener),
    } as unknown as ClinicalDataCipher;
    service = new FhirExportService(prisma, cipher);
  });

  it('test_should_decrypt_entries_and_never_export_ciphertext', async () => {
    const bundle = await service.clinicalRecord(PACIENTE, NOW);

    expect(opener).toHaveBeenCalledWith(clinicalContentAt(ASIENTO), {
      $enc: 'cifrado',
    });
    expect(JSON.stringify(bundle)).not.toContain('$enc');
    expect(bundle.entry.map((e) => e.resource.resourceType)).toEqual([
      'Patient',
      'Practitioner',
      'ClinicalImpression',
    ]);
  });

  it('test_should_only_query_own_data_given_patient_id_from_session', async () => {
    await service.clinicalRecord(PACIENTE, NOW);

    expect(patientFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { profile_id: PACIENTE } }),
    );
    expect(entryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { patient_id: PACIENTE } }),
    );
    expect(documentFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { patient_id: PACIENTE } }),
    );
  });

  it('test_should_fail_given_content_cannot_be_decrypted', async () => {
    opener.mockImplementation(() => {
      throw new Error('no se pudo descifrar');
    });

    await expect(service.clinicalRecord(PACIENTE, NOW)).rejects.toThrow(
      'no se pudo descifrar',
    );
  });

  it('test_should_forbid_given_user_is_not_patient', async () => {
    patientFindUnique.mockResolvedValue(null);

    await expect(service.clinicalRecord(PROFESIONAL, NOW)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.medipass(PROFESIONAL, NOW)).rejects.toThrow(
      ForbiddenException,
    );
    expect(entryFindMany).not.toHaveBeenCalled();
  });

  it('test_should_not_read_clinical_entries_given_medipass_only', async () => {
    const bundle = await service.medipass(PACIENTE, NOW);

    expect(bundle.entry.map((e) => e.resource.resourceType)).toEqual([
      'Patient',
    ]);
    expect(entryFindMany).not.toHaveBeenCalled();
    expect(documentFindMany).not.toHaveBeenCalled();
  });
});
