import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient } from '../generated/prisma';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { SupabaseService } from '../src/supabase/supabase.service';
import {
  CLINICAL_ENTRY_RESOURCE_TYPE,
  toClinicalImpression,
} from '../src/clinical-records/clinical-entry.fhir';
import { ClinicalRecordsService } from '../src/clinical-records/clinical-records.service';
import { ClinicalDataCipher } from '../src/common/crypto/clinical-data-cipher';
import { parseKeyring } from '../src/common/crypto/data-encryption';
import { FhirExportService } from '../src/privacy/fhir-export.service';

/**
 * ENG-265 — La exportación FHIR contra Postgres real: lo cifrado (ENG-216) sale
 * en claro, el paciente exporta solo lo suyo y las correcciones apuntan a la
 * original dentro del Bundle. Datos sintéticos.
 */
const prisma = new PrismaClient();
const db = prisma as unknown as PrismaService;
const PROFESSIONAL = '99999999-9999-4999-8999-999999999999';
const created: string[] = [];

const keyring = parseKeyring(`k1:${randomBytes(32).toString('base64')}`);
const cipher = new ClinicalDataCipher(db, keyring);
const noPostgrest = {
  getClientForToken: () => {
    throw new Error('este spec no usa PostgREST');
  },
} as unknown as SupabaseService;
const records = new ClinicalRecordsService(db, noPostgrest, cipher);
const exporter = new FhirExportService(db, cipher);

async function createPatient(lastName: string): Promise<string> {
  const id = randomUUID();
  await prisma.profile.create({
    data: { id, email: `fhir-${id}@test.local`, role: 'PACIENTE' },
  });
  await prisma.patient.create({
    data: { profile_id: id, first_name: 'Test', last_name: lastName },
  });
  created.push(id);
  return id;
}

const form = (reason: string) => ({
  reason,
  findings: 'Sin hallazgos',
  diagnosis: 'Control',
  plan: 'Seguimiento',
});

function append(
  patientId: string,
  reason: string,
  correctsEntryId?: string,
  correctionReason = 'Error de carga',
) {
  const parties = { patientId, professionalId: PROFESSIONAL };
  return records.append({
    patientId,
    professionalId: PROFESSIONAL,
    entryType: correctsEntryId ? 'CORRECCION' : 'CONSULTA',
    fhirResourceType: CLINICAL_ENTRY_RESOURCE_TYPE,
    content: toClinicalImpression(
      form(reason),
      parties,
      new Date(),
      correctsEntryId
        ? { correctsEntryId, reason: correctionReason }
        : undefined,
    ),
    correctsEntryId: correctsEntryId ?? null,
  });
}

describe('Exportación FHIR (integration)', () => {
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
        last_name: 'Fhir',
        license_number: 'MP-FHIR',
      },
    });
  }, 60_000);

  afterEach(async () => {
    if (created.length === 0) return;
    const ids = { in: [...created] };
    await prisma.chainHeadSnapshot.deleteMany({ where: { patient_id: ids } });
    await prisma.clinicalRecordEntry.deleteMany({ where: { patient_id: ids } });
    await prisma.patientDataKey.deleteMany({ where: { patient_id: ids } });
    await prisma.patient.deleteMany({ where: { profile_id: ids } });
    await prisma.profile.deleteMany({ where: { id: ids } });
    created.length = 0;
  });

  afterAll(async () => {
    await prisma.professional.deleteMany({
      where: { profile_id: PROFESSIONAL },
    });
    await prisma.profile.deleteMany({ where: { id: PROFESSIONAL } });
    await prisma.$disconnect();
  });

  it('exporta lo cifrado en claro, solo lo del paciente, con la corrección apuntando a la original', async () => {
    const own = await createPatient('Propio');
    const other = await createPatient('Ajeno');

    const original = await append(own, 'Cefalea persistente');
    const correction = await append(own, 'Cefalea tensional', original.id);
    await append(other, 'Dato de otro paciente');

    // Lo guardado está cifrado de verdad.
    const raw = await prisma.clinicalRecordEntry.findMany({
      where: { patient_id: own },
      select: { content: true },
    });
    expect(JSON.stringify(raw)).not.toContain('Cefalea');

    const bundle = await exporter.clinicalRecord(own, new Date());
    const json = JSON.stringify(bundle);
    expect(json).not.toContain('$enc');
    expect(json).not.toContain('Dato de otro paciente');
    expect(json).not.toContain(other);

    const resources = bundle.entry.map((e) => e.resource) as Record<
      string,
      any
    >[];
    const impressions = resources.filter(
      (r) => r.resourceType === 'ClinicalImpression',
    );
    expect(impressions.map((r) => r.id)).toEqual([original.id, correction.id]);
    expect(impressions[0].description).toBe('Cefalea persistente');
    expect(impressions[1].previous).toEqual({
      reference: `urn:uuid:${original.id}`,
    });

    // Toda referencia urn:uuid del Bundle resuelve a un fullUrl del mismo Bundle.
    const fullUrls = new Set(bundle.entry.map((e) => e.fullUrl));
    const references = [
      ...json.matchAll(/"reference":"(urn:uuid:[^"]+)"/g),
    ].map((m) => m[1]);
    expect(references.length).toBeGreaterThan(0);
    references.forEach((r) => expect(fullUrls.has(r)).toBe(true));
  });

  it('no exporta nada de un usuario que no es paciente', async () => {
    await expect(exporter.clinicalRecord(PROFESSIONAL)).rejects.toThrow(
      /paciente/,
    );
  });
});
