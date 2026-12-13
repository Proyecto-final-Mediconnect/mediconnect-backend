import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import type { PrismaService } from '../prisma/prisma.service';
import { SupabaseAudioStore, type AudioBucket } from './audio-store';

const HEADER = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const LEGACY = '00000000-0000-0000-0000-000000000000';
const job = { id: 'j', consultationId: 'c', patientId: 'p' };
const at = (second: number) => new Date(Date.UTC(2026, 11, 10, 15, 0, second));

function storeWith(
  files: Record<string, Buffer>,
  rows: {
    track: string;
    recording_id: string;
    object_path: string;
    segment_started_at: Date | null;
  }[],
) {
  const prisma = {
    consultationAudioChunk: { findMany: jest.fn().mockResolvedValue(rows) },
  };
  const bucket = {
    download: (path: string) =>
      Promise.resolve({
        data: new Blob([new Uint8Array(files[path])]),
        error: null,
      }),
  };
  return new SupabaseAudioStore(
    prisma as unknown as PrismaService,
    {} as ClinicalDataCipher,
    bucket as unknown as AudioBucket,
  );
}

describe('SupabaseAudioStore.tracks', () => {
  it('no mezcla dos grabaciones simultáneas de la misma pista', async () => {
    // Dos pestañas del paciente: A y B graban a la vez y sus secuencias se
    // intercalan. La base las devuelve ordenadas por grabación.
    const files: Record<string, Buffer> = {
      a0: Buffer.concat([HEADER, Buffer.from('A')]),
      a1: Buffer.from('AA'),
      b0: Buffer.concat([HEADER, Buffer.from('B')]),
      b1: Buffer.from('BBB'),
    };
    const row = (id: string, path: string, second: number) => ({
      track: 'PACIENTE',
      recording_id: id,
      object_path: path,
      segment_started_at: at(second),
    });
    const store = storeWith(files, [
      row('aaaaaaaa-0000-4000-8000-000000000000', 'a0', 0),
      row('aaaaaaaa-0000-4000-8000-000000000000', 'a1', 0),
      row('bbbbbbbb-0000-4000-8000-000000000000', 'b0', 3),
      row('bbbbbbbb-0000-4000-8000-000000000000', 'b1', 3),
    ]);

    const tracks = await store.tracks(job as never);

    expect(
      tracks.map((t) => [t.offsetSec, t.audio.toString('latin1')]),
    ).toEqual([
      [0, `${HEADER.toString('latin1')}AAA`],
      [3, `${HEADER.toString('latin1')}BBBB`],
    ]);
  });

  it('descarta una grabación cuyo primer fragmento no llegó', async () => {
    const files: Record<string, Buffer> = {
      a0: HEADER,
      b1: Buffer.from('sin cabecera'),
    };
    const store = storeWith(files, [
      {
        track: 'PACIENTE',
        recording_id: 'aaaaaaaa-0000-4000-8000-000000000000',
        object_path: 'a0',
        segment_started_at: at(0),
      },
      {
        track: 'PACIENTE',
        recording_id: 'bbbbbbbb-0000-4000-8000-000000000000',
        object_path: 'b1',
        segment_started_at: at(0),
      },
    ]);

    const tracks = await store.tracks(job as never);

    expect(tracks.map((t) => t.audio.length)).toEqual([HEADER.length]);
  });

  it('separa cada grabación y le calcula su desfase', async () => {
    const files: Record<string, Buffer> = {
      // Sin encabezado: se perdió el primer fragmento, no se puede decodificar.
      huerfano: Buffer.from('x'),
      pro1: HEADER,
      pro2: Buffer.from('b'),
      pro3: HEADER,
      pac1: HEADER,
    };
    const rows = [
      ['PACIENTE', 'pac1', at(20)],
      ['PROFESIONAL', 'huerfano', at(0)],
      ['PROFESIONAL', 'pro1', at(5)],
      ['PROFESIONAL', 'pro2', at(5)],
      ['PROFESIONAL', 'pro3', at(90)],
    ].map(([track, object_path, segment_started_at]) => ({
      track,
      recording_id: LEGACY,
      object_path,
      segment_started_at,
    }));
    const prisma = {
      consultationAudioChunk: { findMany: jest.fn().mockResolvedValue(rows) },
    };
    const bucket = {
      download: (path: string) =>
        Promise.resolve({
          data: new Blob([new Uint8Array(files[path])]),
          error: null,
        }),
    };
    const store = new SupabaseAudioStore(
      prisma as unknown as PrismaService,
      {} as ClinicalDataCipher,
      bucket as unknown as AudioBucket,
    );

    const tracks = await store.tracks(job as never);

    expect(tracks.map((t) => [t.speaker, t.offsetSec, t.audio.length])).toEqual(
      [
        ['PACIENTE', 15, 4],
        ['PROFESIONAL', 0, 5],
        ['PROFESIONAL', 85, 4],
      ],
    );
  });
});
