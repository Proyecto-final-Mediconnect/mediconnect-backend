import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { requireAuth } from '../common/http/require-auth';
import { AiSummariesService } from './ai-summaries.service';
import { AcceptSummaryDto } from './dto/accept-summary.dto';

/**
 * El resumen de IA de una consulta (ENG-214, ENG-79, ENG-153).
 *
 * Cuelga de la consulta porque es de la consulta: hay a lo sumo uno por
 * consulta. Solo para el profesional que la atendió; el servicio lo verifica
 * contra el turno, no alcanza con ser profesional.
 */
@Controller('consultations/:consultationId/ai-summary')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PROFESIONAL')
export class AiSummariesController {
  constructor(private readonly summaries: AiSummariesService) {}

  /** Estado del resumen y, si está listo, el borrador y la transcripción. */
  @Get()
  get(
    @Req() req: Request,
    @Param('consultationId', new ParseUuidPipe({ version: '4' }))
    consultationId: string,
  ) {
    return this.summaries.get(requireAuth(req).userId, consultationId);
  }

  /**
   * Acepta el borrador revisado: crea la entrada de la HC con lo que manda el
   * profesional, marcada como asistida por IA. 201 porque crea la entrada.
   * Mismo rate limit que el alta de una entrada: deja una fila que no se borra.
   */
  @Post('accept')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  accept(
    @Req() req: Request,
    @Param('consultationId', new ParseUuidPipe({ version: '4' }))
    consultationId: string,
    @Body() dto: AcceptSummaryDto,
  ) {
    return this.summaries.accept(requireAuth(req).userId, consultationId, dto);
  }

  /** Descarta el borrador: se borra y no entra nada a la HC. */
  @Post('discard')
  @HttpCode(HttpStatus.OK)
  discard(
    @Req() req: Request,
    @Param('consultationId', new ParseUuidPipe({ version: '4' }))
    consultationId: string,
  ) {
    return this.summaries.discard(requireAuth(req).userId, consultationId);
  }

  /** Vuelve a generar un resumen que falló. */
  @Post('retry')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  retry(
    @Req() req: Request,
    @Param('consultationId', new ParseUuidPipe({ version: '4' }))
    consultationId: string,
  ) {
    return this.summaries.retry(requireAuth(req).userId, consultationId);
  }
}
