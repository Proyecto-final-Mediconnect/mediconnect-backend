import { ForbiddenException, Injectable } from '@nestjs/common';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { clinicalContentAt } from '../common/crypto/data-encryption';
import { PrismaService } from '../prisma/prisma.service';
import {
  clinicalRecordResources,
  medipassResources,
  toBundle,
  type FhirPatientSource,
} from './fhir-bundle';

const PATIENT_SELECT = {
  profile_id: true,
  first_name: true,
  last_name: true,
  birth_date: true,
  sex: true,
  dni: true,
  phone: true,
  address: true,
  blood_type: true,
  allergies: true,
  medications: true,
  conditions: true,
  emergency_contact: true,
} as const;

/**
 * ENG-265 — Exportación FHIR R5 del paciente (ADR-015): su historia clínica
 * completa o solo el MediPass, para llevarlos a otro sistema de salud. Es el
 * derecho de acceso de siempre (Ley 25.326, art. 14; Ley 26.529, art. 14) en un
 * formato que entiende otro sistema. Solo para pacientes: es su historia.
 */
@Injectable()
export class FhirExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: ClinicalDataCipher,
  ) {}

  async medipass(userId: string, now: Date = new Date()) {
    const patient = await this.patient(userId);
    return toBundle(medipassResources(patient), now);
  }

  async clinicalRecord(userId: string, now: Date = new Date()) {
    const patient = await this.patient(userId);
    const [entries, documents] = await Promise.all([
      this.prisma.clinicalRecordEntry.findMany({
        where: { patient_id: userId },
        orderBy: { sequence_number: 'asc' },
        select: {
          id: true,
          content: true,
          professional: {
            select: {
              profile_id: true,
              first_name: true,
              last_name: true,
              license_number: true,
              license_jurisdiction: true,
            },
          },
        },
      }),
      this.prisma.patientDocument.findMany({
        where: { patient_id: userId },
        orderBy: { uploaded_at: 'asc' },
        select: {
          id: true,
          type: true,
          title: true,
          document_date: true,
          source_institution: true,
          mime_type: true,
          size_bytes: true,
          sha256: true,
          uploaded_at: true,
          withdrawn_at: true,
        },
      }),
    ]);

    const open = await this.cipher.openerFor(userId);
    return toBundle(
      [
        ...medipassResources(patient),
        ...clinicalRecordResources(
          userId,
          entries.map((e) => ({
            id: e.id,
            content: open(clinicalContentAt(e.id), e.content),
            professional: e.professional,
          })),
          documents.map((d) => ({
            ...d,
            type: String(d.type),
            size_bytes: Number(d.size_bytes),
          })),
        ),
      ],
      now,
    );
  }

  private async patient(userId: string): Promise<FhirPatientSource> {
    const patient = await this.prisma.patient.findUnique({
      where: { profile_id: userId },
      select: PATIENT_SELECT,
    });
    if (!patient) {
      throw new ForbiddenException(
        'La exportación en FHIR es de la historia clínica del paciente.',
      );
    }
    return patient;
  }
}
