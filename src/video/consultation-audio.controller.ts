import {
  BadRequestException,
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { requireAuth } from '../common/http/require-auth';
import {
  ConsultationAudioService,
  MAX_AUDIO_CHUNK_BYTES,
} from './consultation-audio.service';
import { UploadAudioChunkDto } from './dto/upload-audio-chunk.dto';

/** Audio de una consulta (ENG-125): lo sube el profesional que la atiende. */
@Controller('consultations/:consultationId/audio')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PROFESIONAL')
export class ConsultationAudioController {
  constructor(private readonly audio: ConsultationAudioService) {}

  /** Dos pistas por minuto, con margen para los reintentos. */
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
    @Param('consultationId', new ParseUUIDPipe({ version: '4' }))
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
