import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isJoinableStatus } from './consultation.config';
import { RecordingAvailability } from './recording-availability';
import {
  CONSENT_DECLINED_ACTION,
  CONSENT_GRANTED_ACTION,
  RECORDING_CONSENT_TEXT,
  RECORDING_CONSENT_VERSION,
  readConsent,
  type ConsentStatus,
} from './recording-consent';

export interface RecordingConsentView {
  /** Si este entorno graba. En `false` no hay nada que preguntar. */
  available: boolean;
  version: string;
  text: string[];
  status: ConsentStatus;
  /** Hasta que entran los dos, la decisión se puede cambiar. */
  canChange: boolean;
  /** Si esta consulta se graba. */
  recording: boolean;
}

/**
 * La autorización se hace acá y no con RLS: Prisma entra como owner. Un turno
 * ajeno responde 404 para no confirmar que existe.
 */
@Injectable()
export class RecordingConsentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: RecordingAvailability,
  ) {}

  async get(
    userId: string,
    appointmentId: string,
  ): Promise<RecordingConsentView> {
    const appointment = await this.participantAppointment(
      userId,
      appointmentId,
    );
    return this.view(appointmentId, started(appointment));
  }

  async decide(
    userId: string,
    appointmentId: string,
    decision: { accepted: boolean; version: string },
  ): Promise<RecordingConsentView> {
    const appointment = await this.participantAppointment(
      userId,
      appointmentId,
    );
    if (appointment.patient_id !== userId) {
      throw new ForbiddenException(
        'Solo el paciente puede decidir sobre la grabación.',
      );
    }
    if (!this.availability.available) {
      throw new ConflictException('Las consultas no se están grabando.');
    }
    if (decision.version !== RECORDING_CONSENT_VERSION) {
      throw new ConflictException(
        'El texto del consentimiento cambió. Recargá la página y volvé a leerlo.',
      );
    }
    if (!isJoinableStatus(appointment.status) || started(appointment)) {
      throw new ConflictException(
        'La consulta ya empezó o el turno no está activo: la decisión no se puede cambiar.',
      );
    }

    await this.prisma.auditLog.create({
      data: {
        actor_id: userId,
        action: decision.accepted
          ? CONSENT_GRANTED_ACTION
          : CONSENT_DECLINED_ACTION,
        resource_type: 'appointment',
        resource_id: appointmentId,
        metadata: { version: RECORDING_CONSENT_VERSION },
      },
    });

    return this.view(appointmentId, false);
  }

  private async view(
    appointmentId: string,
    hasStarted: boolean,
  ): Promise<RecordingConsentView> {
    const status = await readConsent(this.prisma, appointmentId);
    const available = this.availability.available;
    return {
      available,
      version: RECORDING_CONSENT_VERSION,
      text: RECORDING_CONSENT_TEXT,
      status,
      canChange: available && !hasStarted,
      recording: available && status === 'GRANTED',
    };
  }

  private async participantAppointment(userId: string, appointmentId: string) {
    const appointment = await this.prisma.appointment.findFirst({
      where: {
        id: appointmentId,
        OR: [{ patient_id: userId }, { professional_id: userId }],
      },
      select: {
        patient_id: true,
        status: true,
        consultation: {
          select: { patient_joined_at: true, professional_joined_at: true },
        },
      },
    });
    if (!appointment) {
      throw new NotFoundException('Ese turno no existe.');
    }
    return appointment;
  }
}

/** La consulta empieza cuando entraron los dos. */
function started(appointment: {
  consultation: {
    patient_joined_at: Date | null;
    professional_joined_at: Date | null;
  } | null;
}): boolean {
  return Boolean(
    appointment.consultation?.patient_joined_at &&
    appointment.consultation.professional_joined_at,
  );
}
