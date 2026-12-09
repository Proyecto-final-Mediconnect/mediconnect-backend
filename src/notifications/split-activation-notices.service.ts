import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '../../generated/prisma/client';
import { splitStartsAt } from '../payments/split-rules';
import { PrismaService } from '../prisma/prisma.service';
import { renderNoticeEmail } from './appointment-emails';
import { EmailService } from './email.service';
import { renderInAppNotification } from './in-app-notification-text';

const TYPE = 'ACTIVACION_COBRO_SPLIT' as const;

/**
 * Los estados con los que el profesional sigue en el catálogo con el split
 * prendido: el mismo criterio que `withPaymentAccount` (`split-rules.ts`).
 */
const CAN_COLLECT = ['VINCULADA', 'ERROR'] as const;

/** Lo que devuelve una corrida del job, para `job_runs`. */
export interface SplitActivationSummary {
  /** La fecha anunciada, o `null` si no hay (y entonces no se hizo nada). */
  startsAt: string | null;
  /** Profesionales validados sin una cuenta que sirva. */
  pending: number;
  inApp: number;
  emails: number;
  failed: number;
}

/**
 * ENG-255 (ADR-019 §9): avisa a los profesionales validados que todavía no
 * vincularon su cuenta de MercadoPago cuándo se prende el split. Con el split
 * prendido, quien no tiene cuenta sale del catálogo: sin este aviso se
 * enterarían por la falta de reservas.
 *
 * Sale una vez por profesional y por fecha, en la campanita y por mail. La
 * unicidad de `notifications` es por turno y acá no hay turno
 * (`appointment_id` es `null`), así que el control es una consulta previa por
 * `payload.startsAt`: cambiar la fecha vuelve a avisar, y repetir el job no.
 *
 * **Nunca tira por un profesional**: si uno falla se loguea y se sigue con el
 * resto; la próxima corrida lo reintenta, porque no quedó registrado.
 */
@Injectable()
export class SplitActivationNoticesService {
  private readonly logger = new Logger(SplitActivationNoticesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
  ) {}

  async notifyUnlinkedProfessionals(
    now: Date = new Date(),
  ): Promise<SplitActivationSummary> {
    const startsAt = splitStartsAt(
      this.config.get<string>('PAYMENTS_SPLIT_STARTS_AT'),
    );
    const summary: SplitActivationSummary = {
      startsAt,
      pending: 0,
      inApp: 0,
      emails: 0,
      failed: 0,
    };
    if (!startsAt) return summary;

    const professionals = await this.prisma.professional.findMany({
      where: {
        status: 'VALIDADO',
        OR: [
          { payment_account: { is: null } },
          { payment_account: { is: { status: { notIn: [...CAN_COLLECT] } } } },
        ],
      },
      select: {
        profile_id: true,
        first_name: true,
        profile: { select: { email: true } },
      },
    });
    summary.pending = professionals.length;
    if (professionals.length === 0) return summary;

    // Lo que ya salió para esta fecha, por canal.
    const sent = await this.prisma.notification.findMany({
      where: {
        type: TYPE,
        user_id: { in: professionals.map((p) => p.profile_id) },
        payload: { path: ['startsAt'], equals: startsAt },
      },
      select: { user_id: true, channel: true },
    });
    const already = new Set(sent.map((n) => `${n.user_id}:${n.channel}`));

    const payload: Prisma.InputJsonObject = { startsAt };
    const { title, body } = renderInAppNotification(TYPE, payload);
    const url = this.webUrl('/profesional/cobros');
    const withEmail = this.email.isConfigured();

    for (const professional of professionals) {
      const id = professional.profile_id;
      try {
        if (!already.has(`${id}:IN_APP`)) {
          await this.prisma.notification.create({
            data: {
              user_id: id,
              type: TYPE,
              channel: 'IN_APP',
              payload,
              sent_at: now,
            },
          });
          summary.inApp++;
        }

        if (withEmail && !already.has(`${id}:EMAIL`)) {
          await this.email.send({
            to: professional.profile.email,
            ...renderNoticeEmail({
              greeting: professional.first_name
                ? `Hola, ${professional.first_name}:`
                : 'Hola:',
              title,
              body,
              url,
              label: 'Vincular mi cuenta',
            }),
            // Una por profesional y fecha: un reintento del envío no duplica.
            idempotencyKey: `split-activation:${id}:${startsAt}`,
          });
          await this.prisma.notification.create({
            data: {
              user_id: id,
              type: TYPE,
              channel: 'EMAIL',
              payload,
              sent_at: now,
            },
          });
          summary.emails++;
        }
      } catch (error) {
        summary.failed++;
        this.logger.warn(
          `No se pudo avisar la activación del split a ${id}: ${String(error)}`,
        );
      }
    }
    return summary;
  }

  /** Una ruta de la web, o `null` si `WEB_ORIGIN` no es una URL única. */
  private webUrl(path: string): string | null {
    const configured = this.config.get<string>('WEB_ORIGIN');
    if (!configured || configured.includes(',')) return null;
    try {
      return `${new URL(configured).origin}${path}`;
    } catch {
      return null;
    }
  }
}
