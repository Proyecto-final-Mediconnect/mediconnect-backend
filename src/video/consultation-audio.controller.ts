import {
  BadRequestException,
  Body,
  Controller,
  Param,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { requireAuth } from '../common/http/require-auth';
import {
  ConsultationAudioService,
  MAX_AUDIO_CHUNK_BYTES,
} from './consultation-audio.service';
import { UploadAudioChunkDto } from './dto/upload-audio-chunk.dto';

/** Audio de una consulta (ENG-125): cada participante sube el de su micrófono. */
@Controller('consultations/:consultationId/audio')
@UseGuards(JwtAuthGuard)
export class ConsultationAudioController {
  constructor(private readonly audio: ConsultationAudioService) {}

  /** Un fragmento por minuto, con margen para los reintentos. */
  @Post()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: MAX_AUDIO_CHUNK_BYTES,
        files: 1,
        fields: 4,
        parts: 6,
        fieldSize: 64,
      },
    }),
  )
  upload(
    @Req() req: Request,
    @Param('consultationId', new ParseUuidPipe({ version: '4' }))
    consultationId: string,
    @UploadedFile() file: { buffer: Buffer } | undefined,
    @Body() dto: UploadAudioChunkDto,
  ) {
    if (!file) {
      throw new BadRequestException('Adjuntá el audio en el campo "file".');
    }
    return this.audio.store(
      requireAuth(req).userId,
      consultationId,
      dto,
      file.buffer,
    );
  }
}
