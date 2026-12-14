/**
 * ENG-214 — El audio de la consulta en el bucket privado `consultation-audio`
 * (ADR-020, puntos 2 y 7).
 *
 * Lo escribe la captura del navegador de cada participante (ENG-125): un
 * fragmento por minuto, cifrado con la DEK del paciente, en
 * `<consultation_id>/<pista>/<uuid>.webm.enc`, con su fila en
 * `consultation_audio_chunks`. Este archivo es el otro lado del contrato: lo lee
 * el pipeline y lo borra apenas guarda la transcripción.
 *
 * Los fragmentos de una grabación (un `MediaRecorder`) concatenados en orden
 * forman un archivo válido; el primero trae el encabezado del contenedor. Una
 * pista puede tener varias grabaciones: si la página se recargó o si la
 * consulta está abierta en dos pestañas. Cada fragmento trae el `recording_id`
 * de su grabación; los de la web anterior (id en ceros) se separan por la
 * cabecera WebM.
 *
 * ENG-268: el profesional además graba la voz del paciente que le llega por la
 * llamada (`PACIENTE_RESPALDO`). De las dos fuentes del paciente se usa una.
 */
import { createClient } from '@supabase/supabase-js';
import type {
  AudioSource,
  AudioTrack,
  PipelineJob,
} from '../ai/summary/summary-pipeline';
import { startsWebmRecording } from '../ai/summary/webm';
import type { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { storedFileAt } from '../common/crypto/data-encryption';
import type { PrismaService } from '../prisma/prisma.service';
import { isEncryptedObject, objectIdOf } from '../stored-files/object-path';

export const AUDIO_BUCKET = 'consultation-audio';

/** El audio que no se pudo procesar se borra igual a las 72 h (ADR-020, punto 7). */
export const AUDIO_RETENTION_HOURS = 72;

/** Lo que se usa del cliente de Storage de Supabase, para poder probarlo. */
export interface AudioBucket {
  download(
    path: string,
  ): Promise<{ data: Blob | null; error: { message: string } | null }>;
  remove(paths: string[]): Promise<{ error: { message: string } | null }>;
}

/**
 * El bucket con la service role, para el pipeline que corre fuera de Nest
 * (GitHub Actions). Vive acá y no en `ai-pipeline/` para que
 * `@supabase/supabase-js` se resuelva desde las dependencias del backend.
 */
export function serviceAudioBucket(
  url: string,
  serviceRoleKey: string,
): AudioBucket {
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  }).storage.from(AUDIO_BUCKET);
}

export class SupabaseAudioStore implements AudioSource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: ClinicalDataCipher,
    private readonly bucket: AudioBucket,
  ) {}

  async tracks(job: PipelineJob): Promise<AudioTrack[]> {
    const chunks = await this.prisma.consultationAudioChunk.findMany({
      where: { consultation_id: job.consultationId },
      orderBy: [{ track: 'asc' }, { recording_id: 'asc' }, { sequence: 'asc' }],
      select: {
        track: true,
        recording_id: true,
        object_path: true,
        segment_started_at: true,
        size_bytes: true,
      },
    });
    const useBackup = backupReplacesPatient(chunks);

    const recordings: {
      key: string;
      speaker: AudioTrack['speaker'];
      parts: Buffer[];
      extension: string;
      startedAt: number | null;
    }[] = [];
    for (const chunk of chunks) {
      // De la voz del paciente se usa una sola fuente: la suya o el respaldo.
      if (chunk.track === (useBackup ? 'PACIENTE' : BACKUP_TRACK)) continue;
      const speaker: AudioTrack['speaker'] =
        chunk.track === BACKUP_TRACK ? 'PACIENTE' : chunk.track;
      const key = `${chunk.track}/${chunk.recording_id}`;
      const bytes = await this.read(job.patientId, chunk.object_path);
      if (startsWebmRecording(bytes)) {
        recordings.push({
          key,
          speaker,
          parts: [bytes],
          extension: extensionOf(chunk.object_path),
          startedAt: chunk.segment_started_at?.getTime() ?? null,
        });
        continue;
      }
      // Sin un encabezado antes en la misma grabación, el fragmento no se
      // puede decodificar: se descarta. Con dos pestañas grabando la misma
      // pista, el `recording_id` evita pegar fragmentos de otro contenedor.
      const current = recordings.at(-1);
      if (current?.key === key) current.parts.push(bytes);
    }

    const starts = recordings.flatMap((r) => r.startedAt ?? []);
    const origin = Math.min(...starts);
    return recordings.map(({ speaker, parts, extension, startedAt }) => ({
      speaker,
      audio: Buffer.concat(parts),
      extension,
      offsetSec: startedAt === null ? 0 : (startedAt - origin) / 1000,
    }));
  }

  async deleteAll(job: PipelineJob, now: Date): Promise<void> {
    await removeChunks(this.prisma, this.bucket, {
      consultation_id: job.consultationId,
    });
    await this.prisma.consultationSummary.updateMany({
      where: { id: job.id },
      data: { audio_deleted_at: now, updated_at: now },
    });
  }

  private async read(patientId: string, path: string): Promise<Buffer> {
    const { data, error } = await this.bucket.download(path);
    if (error || !data) {
      throw new Error(
        `No se pudo bajar un fragmento de audio: ${error?.message ?? 'sin datos'}`,
      );
    }
    const blob = Buffer.from(await data.arrayBuffer());
    if (!isEncryptedObject(path)) return blob;
    return this.cipher.openFile(
      patientId,
      storedFileAt(AUDIO_BUCKET, objectIdOf(path)),
      blob,
    );
  }
}

/** La voz del paciente grabada en el navegador del profesional (ENG-268). */
export const BACKUP_TRACK = 'PACIENTE_RESPALDO';

/**
 * Si la voz del paciente sale del respaldo (ENG-268). El profesional siempre
 * graba, además de su micrófono, lo que le llega del paciente por la llamada.
 * La grabación del propio paciente suena mejor (no pasa por la red), así que se
 * prefiere; se usa el respaldo cuando el paciente no grabó (entró desde la app
 * mobile o desde un iPhone) o grabó menos de la mitad (se le cortó). Las dos
 * pistas son Opus a la misma tasa: los bytes miden la duración.
 */
export function backupReplacesPatient(
  chunks: { track: string; size_bytes: number }[],
): boolean {
  let own = 0;
  let backup = 0;
  for (const chunk of chunks) {
    if (chunk.track === 'PACIENTE') own += chunk.size_bytes;
    if (chunk.track === BACKUP_TRACK) backup += chunk.size_bytes;
  }
  return backup > 0 && own < backup / 2;
}

/**
 * Borra los fragmentos que cumplen `where`: primero del bucket, después las
 * filas. Si el bucket falla, las filas quedan y la próxima purga lo reintenta.
 * Devuelve cuántos borró.
 */
export async function removeChunks(
  prisma: PrismaService,
  bucket: AudioBucket,
  where: { consultation_id?: string; created_at?: { lt: Date } },
): Promise<number> {
  const chunks = await prisma.consultationAudioChunk.findMany({
    where,
    select: { id: true, object_path: true },
    take: 1000,
  });
  if (chunks.length === 0) return 0;

  const { error } = await bucket.remove(chunks.map((c) => c.object_path));
  if (error) {
    throw new Error(`No se pudo borrar el audio del bucket: ${error.message}`);
  }
  await prisma.consultationAudioChunk.deleteMany({
    where: { id: { in: chunks.map((c) => c.id) } },
  });
  return chunks.length;
}

/** `…/<uuid>.webm.enc` → `webm`. */
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.enc$/, '');
  const dot = name.lastIndexOf('.');
  return dot === -1 ? 'webm' : name.slice(dot + 1);
}
