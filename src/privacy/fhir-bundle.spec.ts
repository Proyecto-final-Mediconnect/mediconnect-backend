import {
  clinicalRecordResources,
  derivedId,
  DNI_SYSTEM,
  genderOf,
  medipassResources,
  SHA256_EXTENSION,
  toBundle,
  type FhirPatientSource,
} from './fhir-bundle';

const PACIENTE = '11111111-1111-4111-8111-111111111111';
const PROFESIONAL = '22222222-2222-4222-8222-222222222222';
const ASIENTO = '33333333-3333-4333-8333-333333333333';
const CORREGIDO = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-13T15:00:00.000Z');

function paciente(over: Partial<FhirPatientSource> = {}): FhirPatientSource {
  return {
    profile_id: PACIENTE,
    first_name: 'Ana',
    last_name: 'Gómez',
    birth_date: new Date('1990-05-04T00:00:00.000Z'),
    sex: 'Femenino',
    dni: '30123456',
    phone: '+54 351 555-0000',
    address: 'Av. Siempre Viva 742, Córdoba',
    blood_type: '0+',
    allergies: [
      { que: 'Penicilina', gravedad: 'Grave' },
      { que: '' },
      'basura',
    ],
    medications: [
      { droga: 'Levotiroxina', dosis: '50 mcg/día', nota: 'En ayunas' },
    ],
    conditions: [{ nombre: 'Hipotiroidismo', codigo: 'E03.9' }],
    emergency_contact: {
      nombre: 'Luis Gómez',
      vinculo: 'Hermano',
      telefono: '351 444',
    },
    ...over,
  };
}

const byType = (rs: { resourceType: string }[], t: string) =>
  rs.filter((r) => r.resourceType === t) as Record<string, any>[];

describe('medipassResources (ENG-265)', () => {
  it('test_should_map_patient_with_dni_gender_and_emergency_contact', () => {
    const [patient] = byType(medipassResources(paciente()), 'Patient');

    expect(patient).toMatchObject({
      id: PACIENTE,
      identifier: [{ system: DNI_SYSTEM, value: '30123456' }],
      name: [{ family: 'Gómez', given: ['Ana'] }],
      gender: 'female',
      birthDate: '1990-05-04',
      contact: [
        {
          relationship: [{ text: 'Hermano' }],
          name: { text: 'Luis Gómez' },
          telecom: [{ system: 'phone', value: '351 444' }],
        },
      ],
    });
  });

  it('test_should_map_vital_block_with_loinc_blood_type_and_skip_invalid_items', () => {
    const rs = medipassResources(paciente());

    expect(byType(rs, 'Observation')[0].code.coding[0]).toEqual(
      expect.objectContaining({ system: 'http://loinc.org', code: '882-1' }),
    );
    // La alergia vacía y la que no es un objeto no salen.
    const allergies = byType(rs, 'AllergyIntolerance');
    expect(allergies).toHaveLength(1);
    expect(allergies[0]).toMatchObject({
      code: { text: 'Penicilina' },
      criticality: 'high',
      patient: { reference: `urn:uuid:${PACIENTE}` },
    });
    expect(byType(rs, 'Condition')[0].code).toEqual({
      text: 'Hipotiroidismo (E03.9)',
    });
    expect(byType(rs, 'MedicationStatement')[0]).toMatchObject({
      status: 'recorded',
      medication: { concept: { text: 'Levotiroxina' } },
      dosage: [{ text: '50 mcg/día' }],
    });
  });

  it('test_should_omit_missing_fields_given_patient_without_data', () => {
    const rs = medipassResources(
      paciente({
        dni: null,
        sex: null,
        birth_date: null,
        phone: null,
        address: null,
        blood_type: null,
        allergies: null,
        medications: 'no es lista',
        conditions: [],
        emergency_contact: { nombre: 'Sin teléfono' },
      }),
    );

    expect(rs).toHaveLength(1);
    expect(Object.keys(rs[0]).sort()).toEqual([
      'active',
      'id',
      'name',
      'resourceType',
    ]);
  });

  it('test_should_give_same_ids_given_same_export_repeated', () => {
    const ids = (p: FhirPatientSource) => medipassResources(p).map((r) => r.id);
    expect(ids(paciente())).toEqual(ids(paciente()));
    expect(derivedId('a', 'b')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe('genderOf', () => {
  it.each([
    ['Femenino', 'female'],
    ['m', 'male'],
    ['Varón', 'male'],
    ['X', 'other'],
    ['prefiero no decir', 'unknown'],
    [null, undefined],
  ])('%s → %s', (sex, gender) => {
    expect(genderOf(sex)).toBe(gender);
  });
});

describe('clinicalRecordResources (ENG-265)', () => {
  const profesional = {
    profile_id: PROFESIONAL,
    first_name: 'Valeria',
    last_name: 'Ocampo',
    license_number: 'MP 1234',
    license_jurisdiction: 'Córdoba',
  };
  const impression = (extra: Record<string, unknown> = {}) => ({
    resourceType: 'ClinicalImpression',
    status: 'completed',
    subject: { reference: `Patient/${PACIENTE}` },
    performer: { reference: `Practitioner/${PROFESIONAL}` },
    date: '2026-12-10T15:00:00.000Z',
    description: 'Control',
    ...extra,
  });

  it('test_should_export_entries_with_bundle_references_and_one_practitioner', () => {
    const rs = clinicalRecordResources(
      PACIENTE,
      [
        { id: CORREGIDO, content: impression(), professional: profesional },
        {
          id: ASIENTO,
          content: impression({
            previous: { reference: `ClinicalImpression/${CORREGIDO}` },
          }),
          professional: profesional,
        },
      ],
      [],
    );

    expect(byType(rs, 'Practitioner')).toEqual([
      expect.objectContaining({
        id: PROFESIONAL,
        identifier: [
          expect.objectContaining({
            value: 'MP 1234',
            assigner: { display: 'Córdoba' },
          }),
        ],
      }),
    ]);
    const [, corrected] = byType(rs, 'ClinicalImpression');
    expect(corrected).toMatchObject({
      id: ASIENTO,
      subject: { reference: `urn:uuid:${PACIENTE}` },
      performer: { reference: `urn:uuid:${PROFESIONAL}` },
      previous: { reference: `urn:uuid:${CORREGIDO}` },
    });
  });

  it('test_should_not_modify_stored_content_given_export', () => {
    const content = impression();
    clinicalRecordResources(
      PACIENTE,
      [{ id: ASIENTO, content, professional: null }],
      [],
    );

    // Lo guardado entra al hash: la exportación trabaja sobre una copia.
    expect(content.subject.reference).toBe(`Patient/${PACIENTE}`);
  });

  it('test_should_map_documents_with_sha256_and_withdrawn_status', () => {
    const [doc] = clinicalRecordResources(
      PACIENTE,
      [],
      [
        {
          id: ASIENTO,
          type: 'ESTUDIO',
          title: 'Hemograma',
          document_date: new Date('2026-11-02T00:00:00.000Z'),
          source_institution: 'Hospital Privado',
          mime_type: 'application/pdf',
          size_bytes: 1024,
          sha256: 'ab'.repeat(32),
          uploaded_at: NOW,
          withdrawn_at: NOW,
        },
      ],
    ) as Record<string, any>[];

    expect(doc).toMatchObject({
      resourceType: 'DocumentReference',
      status: 'superseded',
      description: `Hemograma (retirado por el paciente el ${NOW.toISOString().slice(0, 10)})`,
      subject: { reference: `urn:uuid:${PACIENTE}` },
      custodian: { display: 'Hospital Privado' },
    });
    expect(doc.content[0].attachment).toMatchObject({
      contentType: 'application/pdf',
      size: '1024',
      creation: '2026-11-02',
      extension: [{ url: SHA256_EXTENSION, valueString: 'ab'.repeat(32) }],
    });
  });
});

describe('toBundle', () => {
  it('test_should_build_collection_with_unique_urn_full_urls', () => {
    const bundle = toBundle(medipassResources(paciente()), NOW);

    expect(bundle).toMatchObject({
      resourceType: 'Bundle',
      type: 'collection',
      timestamp: NOW.toISOString(),
    });
    const urls = bundle.entry.map((e) => e.fullUrl);
    expect(new Set(urls).size).toBe(urls.length);
    bundle.entry.forEach((e) =>
      expect(e.fullUrl).toBe(`urn:uuid:${e.resource.id}`),
    );
  });
});
