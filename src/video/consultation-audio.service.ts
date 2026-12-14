import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { AUDIO_BUCKET } from '../ai-summaries/audio-store';
import { ENQUEUE_GRACE_MS } from '../ai-summaries/ai-summary-queue.service';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { storedFileAt } from '../common/crypto/data-encryption';
import { startsWebmRecording } from '../ai/summary/webm';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import { joinWindowFor } from './consultation.config';
import {
  BACKUP_TRACK,
  type UploadAudioChunkDto,
} from './dto/upload-audio-chunk.dto';
import { RecordingAvailability } from './recording-availability';
import { readConsent } from './recording-consent';

/** Un minuto en Opus a 24 kbps pesa ~180 KB: deja margen para el bitrate variable. */
export const MAX_AUDIO_CHUNK_BYTES = 384 * 1024;

/** Un fragmento por minuto: cubre una consulta larga con varias recargas. */
export const MAX_CHUNKS_PER_TRACK = 300;

/**
 * Tope de bytes por pista: la API de transcripción de OpenAI acepta hasta 25 MB
 * por archivo (~1 h 40 min a 32 kbps). El conteo y el insert no son atómicos: dos subidas a la vez pueden
 * pasarse por un fragmento, que no cambia nada.
 */
export const MAX_TRACK_BYTES = 24 * 1024 * 1024;

/** Los fragmentos de la web anterior, que no manda `recordingId`. */
export const LEGACY_RECORDING_ID = '00000000-0000-0000-0000-000000000000';

/**
 * ENG-125 — Recibe los fragmentos de audio que graba cada participante de su
 * propio micrófono, los cifra con la clave del paciente y los deja donde los lee
 * el pipeline (`ai-summaries/audio-store.ts`). La pista sale del turno, no del
 * cliente: nadie puede hablar en nombre del otro. La única excepción es la pista
 * de respaldo (ENG-268): el profesional sube la voz del paciente tal como le
 * llega por la llamada, y el pipeline la usa solo si falta la del paciente.
 */
type AudioTrackName = 'PROFESIONAL' | 'PACIENTE' | typeof BACKUP_TRACK;

@Injectable()
export class ConsultationAudioService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
    private readonly cipher: ClinicalDataCipher,
    private readonly availability: RecordingAvailability,
  ) {}

  async store(
    userId: string,
    consultationId: string,
    chunk: UploadAudioChunkDto,
    bytes: Buffer,
    now: Date = new Date(),
  ): Promise<{ stored: boolean }> {
    const consultation = await this.prisma.consultation.findFirst({
      where: {
        id: consultationId,
        appointment: {
          OR: [{ patient_id: userId }, { professional_id: userId }],
        },
      },
      select: {
        ended_at: true,
        patient_joined_at: true,
        professional_joined_at: true,
        summary: { select: { id: true } },
        appointment: {
          select: {
            id: true,
            status: true,
            patient_id: true,
            professional_id: true,
            scheduled_at: true,
            duration_minutes: true,
          },
        },
      },
    });
    if (!consultation) {
      throw new NotFoundException('Esa consulta no existe.');
    }
    const { appointment } = consultation;

    if (
      !this.availability.available ||
      (await readConsent(this.prisma, appointment.id)) !== 'GRANTED'
    ) {
      throw new ConflictException('Esta consulta no se graba.');
    }

    const { opensAt, closesAt } = joinWindowFor(
      appointment.scheduled_at,
      appointment.duration_minutes,
    );
    // El último fragmento llega después de cortar: la misma espera que usa la
    // cola antes de procesar la consulta.
    const deadline =
      (consultation.ended_at ?? closesAt).getTime() + ENQUEUE_GRACE_MS;
    if (
      consultation.summary ||
      // Un turno cancelado o reprogramado no graba; uno que el cierre ya pasó
      // a COMPLETADO sí recibe los últimos fragmentos.
      !['CONFIRMADO', 'COMPLETADO'].includes(appointment.status) ||
      now < opensAt ||
      now.getTime() > deadline
    ) {
      throw new ConflictException('La consulta ya no recibe audio.');
    }
    // Se graba recién cuando están los dos. El backend no ve la sala de Daily
    // (no le avisa): lo más cerca que tiene es que los dos pidieron el acceso.
    if (
      !consultation.patient_joined_at ||
      !consultation.professional_joined_at
    ) {
      throw new ConflictException('Todavía no entraron los dos: no se graba.');
    }
    const isPatient = appointment.patient_id === userId;
    // La voz del paciente que llega por la llamada solo la sube el profesional
    // (ENG-268): el paciente graba su propio micrófono o no graba.
    if (chunk.track === BACKUP_TRACK && isPatient) {
      throw new ForbiddenException('Esa pista la sube el profesional.');
    }
    const track: AudioTrackName =
      chunk.track === BACKUP_TRACK
        ? BACKUP_TRACK
        : isPatient
          ? 'PACIENTE'
          : 'PROFESIONAL';
    const recordingId = chunk.recordingId ?? LEGACY_RECORDING_ID;
    const inTrack = await this.prisma.consultationAudioChunk.aggregate({
      where: { consultation_id: consultationId, track },
      _count: { _all: true },
      _sum: { size_bytes: true },
    });
    if (
      inTrack._count._all >= MAX_CHUNKS_PER_TRACK ||
      (inTrack._sum.size_bytes ?? 0) + bytes.length > MAX_TRACK_BYTES
    ) {
      throw new ConflictException('La consulta ya no recibe audio.');
    }
    // El primer fragmento de cada grabación trae la cabecera. Sin `recordingId`
    // (web anterior) solo se puede mirar el primero de la pista.
    const firstOfRecording =
      (await this.prisma.consultationAudioChunk.count({
        where:
          recordingId === LEGACY_RECORDING_ID
            ? { consultation_id: consultationId, track }
            : {
                consultation_id: consultationId,
                track,
                recording_id: recordingId,
              },
      })) === 0;
    if (
      bytes.length === 0 ||
      (firstOfRecording && !startsWebmRecording(bytes))
    ) {
      throw new BadRequestException('El fragmento no es audio WebM.');
    }

    const key = {
      consultation_id: consultationId,
      track,
      recording_id: recordingId,
      sequence: chunk.sequence,
    } as const;
    // Un reintento de la web no duplica el fragmento.
    if (await this.exists(key)) return { stored: false };

    const objectId = randomUUID();
    const path = `${consultationId}/${track}/${objectId}.webm.enc`;
    const sealed = await this.cipher.sealFile(
      appointment.patient_id,
      storedFileAt(AUDIO_BUCKET, objectId),
      bytes,
    );
    const bucket = this.supabase.getServiceClient().storage.from(AUDIO_BUCKET);
    const { error } = await bucket.upload(path, sealed, {
      contentType: 'application/octet-stream',
    });
    if (error) {
      throw new InternalServerErrorException('No pudimos guardar el audio.');
    }

    try {
      await this.prisma.consultationAudioChunk.create({
        data: {
          ...key,
          object_path: path,
          size_bytes: bytes.length,
          segment_started_at: new Date(now.getTime() - chunk.ageMs),
        },
      });
    } catch (cause) {
      // Sin fila, la purga no lo encontraría: se borra ya.
      await bucket.remove([path]);
      if (await this.exists(key)) return { stored: false };
      throw cause;
    }
    return { stored: true };
  }

  private async exists(key: {
    consultation_id: string;
    track: AudioTrackName;
    recording_id: string;
    sequence: number;
  }): Promise<boolean> {
    return (await this.prisma.consultationAudioChunk.count({ where: key })) > 0;
  }
}
