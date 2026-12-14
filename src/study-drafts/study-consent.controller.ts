import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { requireAuth } from '../common/http/require-auth';
import { SkipLegal } from '../legal/skip-legal.decorator';
import { StudyConsentDto } from './dto/study-consent.dto';
import { StudyConsentService } from './study-consent.service';

/**
 * ENG-269 — Consentimiento del paciente para procesar sus estudios en PDF con
 * IA. Lo ve y lo cambia desde Privacidad.
 *
 * `@SkipLegal()`, como el resto de Privacidad: retirar un consentimiento no
 * puede depender de aceptar los términos nuevos. Darlo no lo necesita: el
 * texto completo y su versión van en esta misma pantalla.
 */
@Controller('me/ai-study-consent')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PACIENTE')
@SkipLegal()
export class StudyConsentController {
  constructor(private readonly consent: StudyConsentService) {}

  @Get()
  get(@Req() req: Request) {
    return this.consent.get(requireAuth(req).userId);
  }

  /** Cada decisión deja una fila que no se borra: rate limit ajustado. */
  @Put()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  decide(@Req() req: Request, @Body() dto: StudyConsentDto) {
    return this.consent.decide(requireAuth(req).userId, dto);
  }
}
