import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import type { PrismaService } from '../prisma/prisma.service';
import type { SupabaseService } from '../supabase/supabase.service';
import { ConsultationAudioService } from './consultation-audio.service';
import type { RecordingAvailability } from './recording-availability';
import { RECORDING_CONSENT_VERSION } from './recording-consent';

const NOW = new Date('2026-12-10T15:05:00.000Z');
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2]);
const FIRST = { sequence: 10, ageMs: 60_000 };

function build({
  found = true,
  consent = 'RECORDING_CONSENT_GRANTED',
  endedAt = null as Date | null,
  existing = 0,
} = {}) {
  const prisma = {
    consultation: {
      findFirst: jest.fn().mockResolvedValue(
        found
          ? {
              ended_at: endedAt,
              summary: null,
              appointment: {
                id: 't1',
                patient_id: 'paciente',
                professional_id: 'pro',
                scheduled_at: new Date('2026-12-10T15:00:00.000Z'),
                duration_minutes: 30,
              },
            }
          : null,
      ),
    },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue({
        action: consent,
        metadata: { version: RECORDING_CONSENT_VERSION },
      }),
    },
    consultationAudioChunk: {
      // Primero cuántos hay en la pista; después si este ya está.
      count: jest.fn((args: { where: { sequence?: number } }) =>
        Promise.resolve(
          args.where.sequence === undefined ? existing : existing,
        ),
      ),
      create: jest.fn(),
    },
  };
  const upload = jest.fn().mockResolvedValue({ error: null });
  const supabase = {
    getServiceClient: () => ({ storage: { from: () => ({ upload }) } }),
  };
  const cipher = {
    sealFile: jest.fn().mockResolvedValue(Buffer.from('cifrado')),
  };
  const service = new ConsultationAudioService(
    prisma as unknown as PrismaService,
    supabase as unknown as SupabaseService,
    cipher as unknown as ClinicalDataCipher,
    { available: true } as RecordingAvailability,
  );
  return { service, prisma, upload };
}

describe('ConsultationAudioService', () => {
  it('guarda el fragmento cifrado en la ruta que lee el pipeline', async () => {
    const { service, prisma, upload } = build();

    await expect(service.store('pro', 'c1', FIRST, WEBM, NOW)).resolves.toEqual(
      { stored: true },
    );

    const [path, body] = upload.mock.calls[0] as [string, Buffer];
    expect(path).toMatch(/^c1\/PROFESIONAL\/[0-9a-f-]{36}\.webm\.enc$/);
    expect(body).toEqual(Buffer.from('cifrado'));
    expect(prisma.consultationAudioChunk.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        track: 'PROFESIONAL',
        segment_started_at: new Date(NOW.getTime() - 60_000),
      }) as unknown,
    });
  });

  it('el paciente solo puede grabar su propia pista', async () => {
    const { service, upload } = build();

    await service.store('paciente', 'c1', FIRST, WEBM, NOW);

    const [path] = upload.mock.calls[0] as [string];
    expect(path.startsWith('c1/PACIENTE/')).toBe(true);
  });

  it('un reintento no duplica el fragmento', async () => {
    const { service, upload } = build({ existing: 1 });

    await expect(service.store('pro', 'c1', FIRST, WEBM, NOW)).resolves.toEqual(
      { stored: false },
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it.each([
    ['no participa de la consulta', { found: false }, NotFoundException],
    [
      'el paciente no consintió',
      { consent: 'RECORDING_CONSENT_DECLINED' },
      ConflictException,
    ],
    [
      'la consulta cerró hace rato',
      { endedAt: new Date('2026-12-10T15:00:00.000Z') },
      ConflictException,
    ],
  ])('no guarda nada si %s', async (_caso, options, error) => {
    const { service, upload } = build(options);

    await expect(service.store('pro', 'c1', FIRST, WEBM, NOW)).rejects.toThrow(
      error,
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it('rechaza un primer fragmento que no es WebM', async () => {
    const { service } = build();

    await expect(
      service.store('pro', 'c1', FIRST, Buffer.from('<html>'), NOW),
    ).rejects.toThrow(BadRequestException);
  });
});
