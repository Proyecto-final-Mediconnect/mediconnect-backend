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
import { ConfirmStudyDraftDto } from './dto/confirm-study-draft.dto';
import { SignStudyDraftDto } from './dto/sign-study-draft.dto';
import { StudyDraftsService } from './study-drafts.service';

const uuid = () => new ParseUuidPipe({ version: '4' });

/**
 * Borrador de HC a partir de un estudio en PDF del paciente, con IA.
 *
 * Solo profesionales; el servicio además exige que el borrador sea suyo y que
 * pueda leer la HC del paciente.
 */
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PROFESIONAL')
export class StudyDraftsController {
  constructor(private readonly drafts: StudyDraftsService) {}

  /** "Armar borrador con IA" sobre un PDF del paciente. 202: se procesa aparte. */
  @Post('patient-documents/:documentId/ai-drafts')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  request(
    @Req() req: Request,
    @Param('documentId', uuid()) documentId: string,
  ) {
    return this.drafts.request(requireAuth(req).userId, documentId);
  }

  /** Mis borradores para un paciente, y si la función está prendida. */
  @Get('patients/:patientId/ai-drafts')
  list(@Req() req: Request, @Param('patientId', uuid()) patientId: string) {
    return this.drafts.listForPatient(requireAuth(req).userId, patientId);
  }

  @Get('study-drafts/:draftId')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  get(@Req() req: Request, @Param('draftId', uuid()) draftId: string) {
    return this.drafts.get(requireAuth(req).userId, draftId);
  }

  /** Confirma que el texto tapado que vio se mande al proveedor. */
  @Post('study-drafts/:draftId/confirm')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  confirm(
    @Req() req: Request,
    @Param('draftId', uuid()) draftId: string,
    @Body() dto: ConfirmStudyDraftDto,
  ) {
    return this.drafts.confirm(requireAuth(req).userId, draftId, dto);
  }

  /**
   * Firma el borrador revisado: crea la entrada de la HC. Mismo rate limit que
   * el alta de una entrada: deja una fila que no se borra.
   */
  @Post('study-drafts/:draftId/sign')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  sign(
    @Req() req: Request,
    @Param('draftId', uuid()) draftId: string,
    @Body() dto: SignStudyDraftDto,
  ) {
    return this.drafts.sign(requireAuth(req).userId, draftId, dto);
  }

  @Post('study-drafts/:draftId/discard')
  @HttpCode(HttpStatus.OK)
  discard(@Req() req: Request, @Param('draftId', uuid()) draftId: string) {
    return this.drafts.discard(requireAuth(req).userId, draftId);
  }

  @Post('study-drafts/:draftId/retry')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  retry(@Req() req: Request, @Param('draftId', uuid()) draftId: string) {
    return this.drafts.retry(requireAuth(req).userId, draftId);
  }
}
