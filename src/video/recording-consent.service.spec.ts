import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { SupabaseService } from '../supabase/supabase.service';
import type { RecordingAvailability } from './recording-availability';
import { RECORDING_CONSENT_VERSION } from './recording-consent';
import { RecordingConsentService } from './recording-consent.service';

const PATIENT = 'paciente';
const PROFESSIONAL = 'profesional';
const decision = { accepted: true, version: RECORDING_CONSENT_VERSION };

function build(
  appointment: unknown,
  available = true,
  chunks: { id: string; object_path: string }[] = [],
) {
  const prisma = {
    appointment: { findFirst: jest.fn().mockResolvedValue(appointment) },
    auditLog: {
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    consultation: {
      findUnique: jest.fn().mockResolvedValue({ id: 'c1' }),
    },
    consultationAudioChunk: {
      findMany: jest.fn().mockResolvedValueOnce(chunks).mockResolvedValue([]),
      deleteMany: jest.fn(),
    },
  };
  const remove = jest.fn().mockResolvedValue({ error: null });
  const supabase = {
    getServiceClient: () => ({ storage: { from: () => ({ remove }) } }),
  } as unknown as SupabaseService;
  const service = new RecordingConsentService(
    prisma as unknown as PrismaService,
    { available } as RecordingAvailability,
    supabase,
  );
  return { service, prisma, remove };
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

  it('al no aceptar, borra el audio que el otro participante ya subió', async () => {
    const { service, prisma, remove } = build(turno(), true, [
      { id: 'a1', object_path: 'c1/PROFESIONAL/x.webm.enc' },
    ]);

    await service.decide(PATIENT, 't1', { ...decision, accepted: false });

    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'RECORDING_CONSENT_DECLINED',
      }) as unknown,
    });
    expect(prisma.consultationAudioChunk.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { consultation_id: 'c1' } }),
    );
    expect(remove).toHaveBeenCalledWith(['c1/PROFESIONAL/x.webm.enc']);
    expect(prisma.consultationAudioChunk.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a1'] } },
    });
  });

  it('al aceptar no borra nada', async () => {
    const { service, remove } = build(turno());

    await service.decide(PATIENT, 't1', decision);

    expect(remove).not.toHaveBeenCalled();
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
