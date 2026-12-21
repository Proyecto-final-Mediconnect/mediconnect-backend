import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { requireAuth } from '../common/http/require-auth';
import { InAppNotificationsService } from './in-app-notifications.service';

/** La bandeja de avisos in-app del usuario autenticado (ENG-69). */
@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly notifications: InAppNotificationsService) {}

  /** Últimos avisos in-app y cuántos están sin leer. Sirve a cualquier rol. */
  @Get('me')
  listMine(@Req() req: Request) {
    const { userId } = requireAuth(req);
    return this.notifications.listMine(userId);
  }

  /**
   * Marca como leídos todos los avisos propios (ENG-264). Va antes de
   * `:id/read` solo por orden de lectura: los métodos HTTP no chocan.
   */
  @Post('me/read-all')
  @HttpCode(HttpStatus.OK)
  markAllRead(@Req() req: Request): Promise<{ marked: number }> {
    const { userId } = requireAuth(req);
    return this.notifications.markAllRead(userId);
  }

  /** Marca un aviso propio como leído. */
  @Patch(':id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(
    @Req() req: Request,
    @Param('id', new ParseUuidPipe()) id: string,
  ): Promise<void> {
    const { userId } = requireAuth(req);
    await this.notifications.markRead(userId, id);
  }
}
