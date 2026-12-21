import {
  Body,
  Controller,
  Get,
  Param,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { requireAuth } from '../common/http/require-auth';
import { RecordingConsentDto } from './dto/recording-consent.dto';
import { RecordingConsentService } from './recording-consent.service';

/** Consentimiento de grabación de un turno (ENG-125). */
@Controller('appointments/:appointmentId/recording-consent')
@UseGuards(JwtAuthGuard)
export class RecordingConsentController {
  constructor(private readonly consent: RecordingConsentService) {}

  @Get()
  get(
    @Req() req: Request,
    @Param('appointmentId', new ParseUuidPipe({ version: '4' }))
    appointmentId: string,
  ) {
    return this.consent.get(requireAuth(req).userId, appointmentId);
  }

  /** Cada decisión deja una fila que no se borra: rate limit ajustado. */
  @Put()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  decide(
    @Req() req: Request,
    @Param('appointmentId', new ParseUuidPipe({ version: '4' }))
    appointmentId: string,
    @Body() dto: RecordingConsentDto,
  ) {
    return this.consent.decide(requireAuth(req).userId, appointmentId, dto);
  }
}
