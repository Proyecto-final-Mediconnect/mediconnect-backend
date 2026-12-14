import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import type { PrismaService } from '../prisma/prisma.service';
import type { SupabaseService } from '../supabase/supabase.service';
import {
  ConsultationAudioService,
  LEGACY_RECORDING_ID,
  MAX_CHUNKS_PER_TRACK,
  MAX_TRACK_BYTES,
} from './consultation-audio.service';
import type { RecordingAvailability } from './recording-availability';
import { RECORDING_CONSENT_VERSION } from './recording-consent';

const NOW = new Date('2026-12-10T15:05:00.000Z');
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2]);
const FIRST = { sequence: 10, ageMs: 60_000 };

const JOINED: Date | null = new Date('2026-12-10T15:01:00.000Z');

function build({
  found = true,
  available = true,
  consent = 'RECORDING_CONSENT_GRANTED',
  endedAt = null as Date | null,
  summary = null as { id: string } | null,
  status = 'CONFIRMADO',
  patientJoinedAt = JOINED,
  /** Fragmentos y bytes que ya tiene la pista. */
  inTrack = 0,
  trackBytes = 0,
  /** Fragmentos que ya tiene esta grabación (o la pista, sin `recordingId`). */
  inRecording = 0,
  /** Si este mismo fragmento ya está (un reintento). */
  duplicate = false,
} = {}) {
  const prisma = {
    consultation: {
      findFirst: jest.fn().mockResolvedValue(
        found
          ? {
              ended_at: endedAt,
              patient_joined_at: patientJoinedAt,
              professional_joined_at: JOINED,
              summary,
              appointment: {
                id: 't1',
                status,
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
      aggregate: jest.fn().mockResolvedValue({
        _count: { _all: inTrack },
        _sum: { size_bytes: inTrack ? trackBytes : null },
      }),
      count: jest.fn((args: { where: { sequence?: number } }) =>
        Promise.resolve(
          args.where.sequence === undefined ? inRecording : Number(duplicate),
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
    { available } as RecordingAvailability,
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

  it('test_should_store_backup_track_given_professional_sends_patient_voice', async () => {
    const { service, upload, prisma } = build();

    await service.store(
      'pro',
      'c1',
      { ...FIRST, track: 'PACIENTE_RESPALDO' },
      WEBM,
      NOW,
    );

    const [path] = upload.mock.calls[0] as [string];
    expect(path.startsWith('c1/PACIENTE_RESPALDO/')).toBe(true);
    expect(prisma.consultationAudioChunk.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        track: 'PACIENTE_RESPALDO',
      }) as unknown,
    });
  });

  it('test_should_reject_backup_track_given_patient_sends_it', async () => {
    const { service, upload } = build();

    await expect(
      service.store(
        'paciente',
        'c1',
        { ...FIRST, track: 'PACIENTE_RESPALDO' },
        WEBM,
        NOW,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(upload).not.toHaveBeenCalled();
  });

  it('un reintento no duplica el fragmento', async () => {
    const { service, upload } = build({
      inTrack: 1,
      inRecording: 1,
      duplicate: true,
    });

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
    ['el entorno no graba', { available: false }, ConflictException],
    [
      'la consulta ya tiene resumen',
      { summary: { id: 's1' } },
      ConflictException,
    ],
    ['el turno se canceló', { status: 'CANCELADO' }, ConflictException],
    [
      'el paciente todavía no entró',
      { patientJoinedAt: null },
      ConflictException,
    ],
    [
      'la pista llegó al tope de fragmentos',
      { inTrack: MAX_CHUNKS_PER_TRACK, inRecording: 1 },
      ConflictException,
    ],
    [
      'la pista llegó al tope de bytes',
      { inTrack: 10, trackBytes: MAX_TRACK_BYTES, inRecording: 1 },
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

  it('no recibe audio antes de que abra la sala', async () => {
    const { service, upload } = build();

    await expect(
      service.store(
        'pro',
        'c1',
        FIRST,
        WEBM,
        new Date('2026-12-10T14:00:00.000Z'),
      ),
    ).rejects.toThrow(ConflictException);
    expect(upload).not.toHaveBeenCalled();
  });

  it('guarda cada fragmento con su grabación', async () => {
    const { service, prisma } = build();
    const recordingId = '3f2c9a52-6a0e-4a7e-9a55-0d7f3b1e8c11';

    await service.store('pro', 'c1', { ...FIRST, recordingId }, WEBM, NOW);

    expect(prisma.consultationAudioChunk.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ recording_id: recordingId }) as unknown,
    });
  });

  it('sin recordingId (web anterior) queda en la grabación en ceros', async () => {
    const { service, prisma } = build();

    await service.store('pro', 'c1', FIRST, WEBM, NOW);

    expect(prisma.consultationAudioChunk.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        recording_id: LEGACY_RECORDING_ID,
      }) as unknown,
    });
  });

  it('exige la cabecera en el primer fragmento de cada grabación', async () => {
    // La pista ya tiene audio de otra pestaña, pero esta grabación es nueva.
    const { service, prisma } = build({ inTrack: 5, inRecording: 0 });

    await expect(
      service.store(
        'pro',
        'c1',
        { ...FIRST, recordingId: '3f2c9a52-6a0e-4a7e-9a55-0d7f3b1e8c11' },
        Buffer.from('cluster'),
        NOW,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.consultationAudioChunk.count).toHaveBeenCalledWith({
      where: {
        consultation_id: 'c1',
        track: 'PROFESIONAL',
        recording_id: '3f2c9a52-6a0e-4a7e-9a55-0d7f3b1e8c11',
      },
    });
  });

  it('acepta un fragmento sin cabecera en una grabación ya empezada', async () => {
    const { service } = build({ inTrack: 1, inRecording: 1 });

    await expect(
      service.store(
        'pro',
        'c1',
        { sequence: 11, ageMs: 120_000 },
        Buffer.from('cluster'),
        NOW,
      ),
    ).resolves.toEqual({ stored: true });
  });
});
