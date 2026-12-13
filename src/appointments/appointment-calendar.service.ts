import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { buildIcs } from '../notifications/appointment-calendar';
import { PrismaService } from '../prisma/prisma.service';

/** ENG-193 — El `.ics` de un turno, para quien participa de él. */
@Injectable()
export class AppointmentCalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async ics(userId: string, appointmentId: string): Promise<string> {
    // Prisma no pasa por RLS: la pertenencia va en el `where`. A quien no
    // participa se le responde igual que si el turno no existiera.
    const appointment = await this.prisma.appointment.findFirst({
      where: {
        id: appointmentId,
        OR: [{ patient_id: userId }, { professional_id: userId }],
      },
      select: {
        patient_id: true,
        status: true,
        scheduled_at: true,
        duration_minutes: true,
        created_at: true,
        updated_at: true,
        patient: { select: { first_name: true, last_name: true } },
        professional: { select: { first_name: true, last_name: true } },
      },
    });
    if (!appointment) throw new NotFoundException('Ese turno no existe.');
    if (appointment.status !== 'CONFIRMADO') {
      throw new ConflictException(
        'Solo un turno confirmado se puede agregar al calendario.',
      );
    }

    const other =
      appointment.patient_id === userId
        ? appointment.professional
        : appointment.patient;
    return buildIcs({
      appointmentId,
      counterpart: `${other.first_name} ${other.last_name}`.trim(),
      scheduledAt: appointment.scheduled_at,
      durationMinutes: appointment.duration_minutes,
      url: this.appointmentUrl(appointmentId),
      createdAt: appointment.created_at,
      updatedAt: appointment.updated_at,
    });
  }

  private appointmentUrl(id: string): string | null {
    const origin = this.config.get<string>('WEB_ORIGIN');
    if (!origin || origin.includes(',')) return null;
    return `${origin.replace(/\/+$/, '')}/turnos/${id}`;
  }
}
