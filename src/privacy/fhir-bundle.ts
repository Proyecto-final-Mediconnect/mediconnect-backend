import { createHash } from 'node:crypto';

/**
 * ENG-265 — La historia clínica y el MediPass del paciente como **Bundle FHIR
 * R5** (ADR-013, ADR-015).
 *
 * Funciones puras: reciben lo que ya se leyó (y descifró) de la base y devuelven
 * los recursos. Así el mapeo se prueba sin base, igual que
 * `clinical-records/clinical-entry.fhir.ts`.
 *
 * Decisiones:
 *
 * - **Bundle `collection`**, no `document`: un `document` exige un `Composition`
 *   firmado con secciones, que no tenemos. `collection` es "estos recursos, sin
 *   más contrato", que es lo que es una exportación.
 * - **Las referencias van como `urn:uuid:`**, que es como se resuelven dentro de
 *   un Bundle sin servidor. Los asientos de la HC se guardan con `Patient/<id>`
 *   y `Practitioner/<id>`: la copia exportada se reescribe; lo guardado no se
 *   toca (entra al hash). La verificación de la cadena de hash se hace con la
 *   descarga de datos de siempre, que trae el contenido tal cual.
 * - **Sin códigos inventados.** Lo que el paciente cargó como texto libre va en
 *   `text`. El único código es LOINC 882-1 (grupo y factor), que sí es el que
 *   corresponde.
 * - Los recursos que no tienen fila propia (una alergia es un elemento de una
 *   lista JSON) llevan un UUID derivado de su posición: la misma exportación
 *   repetida da los mismos ids.
 */

export const FHIR_VERSION = '5.0.0';

/** DNI argentino, como lo usa la guía FHIR de Argentina. */
export const DNI_SYSTEM = 'http://www.renaper.gob.ar/dni';
/** Matrícula profesional. `urn:` por lo mismo que las extensiones de la HC. */
export const LICENSE_SYSTEM = 'urn:mediconnect:fhir:identifier:matricula';
/** SHA-256 del archivo: `Attachment.hash` de R5 es SHA-1 y no sirve para esto. */
export const SHA256_EXTENSION = 'urn:mediconnect:fhir:extension:sha256';

type Resource = Record<string, unknown> & { resourceType: string; id: string };

export interface FhirPatientSource {
  profile_id: string;
  first_name: string;
  last_name: string;
  birth_date: Date | null;
  sex: string | null;
  dni: string | null;
  phone: string | null;
  address: string | null;
  blood_type: string | null;
  allergies: unknown;
  medications: unknown;
  conditions: unknown;
  emergency_contact: unknown;
}

export interface FhirProfessionalSource {
  profile_id: string;
  first_name: string;
  last_name: string;
  license_number: string;
  license_jurisdiction: string | null;
}

export interface FhirEntrySource {
  id: string;
  /** El recurso guardado, ya descifrado. */
  content: unknown;
  professional: FhirProfessionalSource | null;
}

export interface FhirDocumentSource {
  id: string;
  type: string;
  title: string;
  document_date: Date | null;
  source_institution: string | null;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  uploaded_at: Date;
  withdrawn_at: Date | null;
}

const ref = (id: string) => ({ reference: `urn:uuid:${id}` });
const day = (d: Date) => d.toISOString().slice(0, 10);

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  return clean.length > 0 ? clean : null;
}

function items(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (v): v is Record<string, unknown> =>
          typeof v === 'object' && v !== null && !Array.isArray(v),
      )
    : [];
}

/** Un UUID estable a partir de un texto (formato de UUID v5, con SHA-1). */
export function derivedId(...parts: string[]): string {
  const h = createHash('sha1').update(parts.join(':')).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * El sexo se carga como texto libre. Se traduce solo lo inequívoco; si no se
 * reconoce, `unknown`, y el texto original no se pierde: va en la descarga de
 * datos.
 */
export function genderOf(sex: string | null): string | undefined {
  const s = text(sex)?.toLowerCase();
  if (!s) return undefined;
  if (/^(f|fem|femenino|mujer)$/.test(s)) return 'female';
  if (/^(m|masc|masculino|var[oó]n|hombre)$/.test(s)) return 'male';
  if (/^(x|otro|no binario)$/.test(s)) return 'other';
  return 'unknown';
}

function criticalityOf(severity: string | null): string | undefined {
  if (!severity) return undefined;
  if (/grave|sever|anafil|alta/i.test(severity)) return 'high';
  if (/leve|baja/i.test(severity)) return 'low';
  return undefined;
}

function patientResource(p: FhirPatientSource): Resource {
  const dni = text(p.dni);
  const phone = text(p.phone);
  const address = text(p.address);
  const gender = genderOf(p.sex);
  const contact =
    typeof p.emergency_contact === 'object' && p.emergency_contact !== null
      ? (p.emergency_contact as Record<string, unknown>)
      : null;
  const contactName = text(contact?.nombre);
  const contactPhone = text(contact?.telefono);
  const relationship = text(contact?.vinculo);

  return {
    resourceType: 'Patient',
    id: p.profile_id,
    ...(dni && { identifier: [{ system: DNI_SYSTEM, value: dni }] }),
    active: true,
    name: [{ use: 'official', family: p.last_name, given: [p.first_name] }],
    ...(phone && { telecom: [{ system: 'phone', value: phone }] }),
    ...(gender && { gender }),
    ...(p.birth_date && { birthDate: day(p.birth_date) }),
    ...(address && { address: [{ text: address }] }),
    ...(contactName &&
      contactPhone && {
        contact: [
          {
            ...(relationship && { relationship: [{ text: relationship }] }),
            name: { text: contactName },
            telecom: [{ system: 'phone', value: contactPhone }],
          },
        ],
      }),
  };
}

/**
 * Lo del MediPass: el paciente y su bloque vital (grupo sanguíneo, alergias,
 * condiciones, medicación y contacto de emergencia).
 */
export function medipassResources(p: FhirPatientSource): Resource[] {
  const subject = ref(p.profile_id);
  const resources: Resource[] = [patientResource(p)];

  const blood = text(p.blood_type);
  if (blood) {
    resources.push({
      resourceType: 'Observation',
      id: derivedId(p.profile_id, 'grupo-sanguineo'),
      status: 'final',
      category: [
        {
          coding: [
            {
              system:
                'http://terminology.hl7.org/CodeSystem/observation-category',
              code: 'laboratory',
            },
          ],
        },
      ],
      code: {
        coding: [
          {
            system: 'http://loinc.org',
            code: '882-1',
            display: 'ABO and Rh group [Type] in Blood',
          },
        ],
        text: 'Grupo sanguíneo y factor',
      },
      subject,
      valueCodeableConcept: { text: blood },
    });
  }

  items(p.allergies).forEach((a, i) => {
    const what = text(a.que);
    if (!what) return;
    const severity = text(a.gravedad);
    const criticality = criticalityOf(severity);
    resources.push({
      resourceType: 'AllergyIntolerance',
      id: derivedId(p.profile_id, 'alergia', String(i)),
      clinicalStatus: {
        coding: [
          {
            system:
              'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
            code: 'active',
          },
        ],
      },
      ...(criticality && { criticality }),
      code: { text: what },
      patient: subject,
      ...(severity && { note: [{ text: `Gravedad: ${severity}` }] }),
    });
  });

  items(p.conditions).forEach((c, i) => {
    const name = text(c.nombre);
    if (!name) return;
    const code = text(c.codigo);
    resources.push({
      resourceType: 'Condition',
      id: derivedId(p.profile_id, 'condicion', String(i)),
      clinicalStatus: {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
            code: 'active',
          },
        ],
      },
      // El código lo carga el paciente sin decir de qué sistema es: va como texto.
      code: { text: code ? `${name} (${code})` : name },
      subject,
    });
  });

  items(p.medications).forEach((m, i) => {
    const drug = text(m.droga);
    if (!drug) return;
    const dose = text(m.dosis);
    const note = text(m.nota);
    resources.push({
      resourceType: 'MedicationStatement',
      id: derivedId(p.profile_id, 'medicacion', String(i)),
      status: 'recorded',
      medication: { concept: { text: drug } },
      subject,
      ...(dose && { dosage: [{ text: dose }] }),
      ...(note && { note: [{ text: note }] }),
    });
  });

  return resources;
}

function practitionerResource(p: FhirProfessionalSource): Resource {
  return {
    resourceType: 'Practitioner',
    id: p.profile_id,
    identifier: [
      {
        system: LICENSE_SYSTEM,
        value: p.license_number,
        ...(p.license_jurisdiction && {
          assigner: { display: p.license_jurisdiction },
        }),
      },
    ],
    name: [{ family: p.last_name, given: [p.first_name] }],
  };
}

/** `Patient/<id>` → `urn:uuid:<id>` en todas las referencias del recurso. */
function withBundleReferences(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withBundleReferences);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      key === 'reference' && typeof v === 'string'
        ? v.replace(/^[A-Za-z]+\/([0-9a-f-]{36})$/i, 'urn:uuid:$1')
        : withBundleReferences(v),
    ]),
  );
}

/**
 * La historia clínica: cada asiento como lo guardó MediConnect (un
 * `ClinicalImpression`), los profesionales que los firmaron y los documentos
 * que aportó el paciente.
 */
export function clinicalRecordResources(
  patientId: string,
  entries: FhirEntrySource[],
  documents: FhirDocumentSource[],
): Resource[] {
  const practitioners = new Map<string, Resource>();
  const impressions: Resource[] = [];
  for (const entry of entries) {
    const content = entry.content;
    if (typeof content !== 'object' || content === null) continue;
    if (
      entry.professional &&
      !practitioners.has(entry.professional.profile_id)
    ) {
      practitioners.set(
        entry.professional.profile_id,
        practitionerResource(entry.professional),
      );
    }
    impressions.push({
      ...(withBundleReferences(content) as Record<string, unknown>),
      resourceType: String(
        (content as { resourceType?: unknown }).resourceType,
      ),
      id: entry.id,
    });
  }

  const docs: Resource[] = documents.map((d) => ({
    resourceType: 'DocumentReference',
    id: d.id,
    // Un documento retirado por el paciente queda, pero marcado. R5 no tiene
    // un estado "retirado" (`superseded` es el más cercano) ni `note` en
    // DocumentReference: el motivo va en la descripción.
    status: d.withdrawn_at ? 'superseded' : 'current',
    type: { text: d.type },
    subject: ref(patientId),
    date: d.uploaded_at.toISOString(),
    description: d.withdrawn_at
      ? `${d.title} (retirado por el paciente el ${day(d.withdrawn_at)})`
      : d.title,
    ...(d.source_institution && {
      custodian: { display: d.source_institution },
    }),
    content: [
      {
        attachment: {
          contentType: d.mime_type,
          title: d.title,
          size: String(d.size_bytes),
          ...(d.document_date && { creation: day(d.document_date) }),
          extension: [{ url: SHA256_EXTENSION, valueString: d.sha256 }],
        },
      },
    ],
  }));

  return [...practitioners.values(), ...impressions, ...docs];
}

/** Arma el Bundle `collection`. */
export function toBundle(resources: Resource[], now: Date) {
  return {
    resourceType: 'Bundle',
    id: derivedId(...resources.map((r) => r.id), now.toISOString()),
    meta: { lastUpdated: now.toISOString() },
    type: 'collection',
    timestamp: now.toISOString(),
    entry: resources.map((resource) => ({
      fullUrl: `urn:uuid:${resource.id}`,
      resource,
    })),
  };
}
