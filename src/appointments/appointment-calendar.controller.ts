import { Controller, Get, Header, Param, Req, UseGuards } from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { requireAuth } from '../common/http/require-auth';
import {
  CALENDAR_CONTENT_TYPE,
  CALENDAR_FILENAME,
} from '../notifications/appointment-calendar';
import { AppointmentCalendarService } from './appointment-calendar.service';

@Controller('appointments')
@UseGuards(JwtAuthGuard)
export class AppointmentCalendarController {
  constructor(private readonly calendar: AppointmentCalendarService) {}

  /** El turno como archivo iCalendar (ENG-193). */
  @Get(':id/calendar.ics')
  @Header('Content-Type', CALENDAR_CONTENT_TYPE)
  @Header('Content-Disposition', `attachment; filename="${CALENDAR_FILENAME}"`)
  @Header('Cache-Control', 'private, no-store')
  ics(
    @Req() req: Request,
    @Param('id', new ParseUuidPipe({ version: '4' })) id: string,
  ) {
    return this.calendar.ics(requireAuth(req).userId, id);
  }
}
