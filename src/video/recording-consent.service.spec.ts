import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { RecordingAvailability } from './recording-availability';
import { RECORDING_CONSENT_VERSION } from './recording-consent';
import { RecordingConsentService } from './recording-consent.service';

const PATIENT = 'paciente';
const PROFESSIONAL = 'profesional';
const decision = { accepted: true, version: RECORDING_CONSENT_VERSION };

function build(appointment: unknown, available = true) {
  const prisma = {
    appointment: { findFirst: jest.fn().mockResolvedValue(appointment) },
    auditLog: {
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
  const service = new RecordingConsentService(
    prisma as unknown as PrismaService,
    { available } as RecordingAvailability,
  );
  return { service, prisma };
}

const turno = (consultation: unknown = null) => ({
  patient_id: PATIENT,
  status: 'CONFIRMADO',
  consultation,
});

describe('RecordingConsentService', () => {
  it('registra la decisión con la versión del texto', async () => {
    const { service, prisma } = build(turno());

    await service.decide(PATIENT, 't1', decision);

    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        actor_id: PATIENT,
        action: 'RECORDING_CONSENT_GRANTED',
        resource_type: 'appointment',
        resource_id: 't1',
        metadata: { version: RECORDING_CONSENT_VERSION },
      },
    });
  });

  it('responde 404 a quien no participa del turno', async () => {
    const { service } = build(null);

    await expect(service.get('otro', 't1')).rejects.toThrow(NotFoundException);
  });

  it('no deja decidir al profesional', async () => {
    const { service, prisma } = build(turno());

    await expect(service.decide(PROFESSIONAL, 't1', decision)).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it.each([
    [
      'la consulta ya empezó',
      turno({
        patient_joined_at: new Date(),
        professional_joined_at: new Date(),
      }),
      true,
      decision,
    ],
    ['el entorno no graba', turno(), false, decision],
    ['el texto cambió', turno(), true, { accepted: true, version: 'v0' }],
  ])('rechaza la decisión si %s', async (_caso, row, available, body) => {
    const { service, prisma } = build(row, available);

    await expect(service.decide(PATIENT, 't1', body)).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
