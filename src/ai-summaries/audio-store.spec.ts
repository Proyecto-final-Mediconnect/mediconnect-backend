import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import type { PrismaService } from '../prisma/prisma.service';
import { SupabaseAudioStore, type AudioBucket } from './audio-store';

const HEADER = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const job = { id: 'j', consultationId: 'c', patientId: 'p' };
const at = (second: number) => new Date(Date.UTC(2026, 11, 10, 15, 0, second));

describe('SupabaseAudioStore.tracks', () => {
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
