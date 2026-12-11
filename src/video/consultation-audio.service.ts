import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { AUDIO_BUCKET } from '../ai-summaries/audio-store';
import { ENQUEUE_GRACE_MS } from '../ai-summaries/ai-summary-queue.service';
import { ClinicalDataCipher } from '../common/crypto/clinical-data-cipher';
import { storedFileAt } from '../common/crypto/data-encryption';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import { joinWindowFor } from './consultation.config';
import type { UploadAudioChunkDto } from './dto/upload-audio-chunk.dto';
import { RecordingAvailability } from './recording-availability';
import { readConsent } from './recording-consent';

/** Un minuto en Opus a 24 kbps pesa ~180 KB. */
export const MAX_AUDIO_CHUNK_BYTES = 1024 * 1024;

/** Cabecera de un contenedor WebM (EBML). */
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/**
 * ENG-125 — Recibe los fragmentos de audio que graba el navegador del
 * profesional, los cifra con la clave del paciente y los deja donde los lee el
 * pipeline (`ai-summaries/audio-store.ts`).
 */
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
        appointment: { professional_id: userId },
      },
      select: {
        ended_at: true,
        summary: { select: { id: true } },
        appointment: {
          select: {
            id: true,
            patient_id: true,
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
    if (consultation.summary || now < opensAt || now.getTime() > deadline) {
      throw new ConflictException('La consulta ya no recibe audio.');
    }
    // Solo el primero trae el encabezado del contenedor.
    if (
      bytes.length === 0 ||
      (chunk.sequence === 0 && !bytes.subarray(0, 4).equals(WEBM_MAGIC))
    ) {
      throw new BadRequestException('El fragmento no es audio WebM.');
    }

    const key = {
      consultation_id: consultationId,
      track: chunk.track,
      sequence: chunk.sequence,
    };
    // Un reintento de la web no duplica el fragmento.
    if (await this.exists(key)) return { stored: false };

    const objectId = randomUUID();
    const path = `${consultationId}/${chunk.track}/${objectId}.webm.enc`;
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
        data: { ...key, object_path: path, size_bytes: bytes.length },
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
    track: UploadAudioChunkDto['track'];
    sequence: number;
  }): Promise<boolean> {
    return (await this.prisma.consultationAudioChunk.count({ where: key })) > 0;
  }
}
