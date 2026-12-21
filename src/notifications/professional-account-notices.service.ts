import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { formatAmount, sinPuntoFinal } from './patient-notices';
import { PrismaService } from '../prisma/prisma.service';
import { renderNoticeEmail } from './appointment-emails';
import { EmailService } from './email.service';
import {
  paymentAccountNoticeText,
  type PaymentAccountProblem,
} from './in-app-notification-text';

/** ENG-259: una cuenta que cambió a revocada o con error en la corrida. */
export interface AdminPaymentAccountProblem {
  professionalId: string;
  status: PaymentAccountProblem;
}

/** `7 de enero de 2027`, en hora de Argentina. */
const LONG_DATE = new Intl.DateTimeFormat('es-AR', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'America/Argentina/Buenos_Aires',
});

/** Lo que el administrador decidió sobre la matrícula (ENG-192). */
export type LicenseDecisionNotice = 'VALIDADO' | 'RECHAZADO';

/**
 * Avisos al profesional sobre su cuenta, que decide el administrador (ENG-220):
 * la validación de la matrícula (ENG-192) y la suspensión y reactivación
 * (ENG-241).
 *
 * Van por mail, que es lo que el profesional mira cuando todavía no puede
 * atender. Son **best-effort**: la decisión ya quedó escrita y auditada, así que
 * un mail que no sale se loguea y no la deshace. Sin Resend configurado no se
 * manda nada.
 */
@Injectable()
export class ProfessionalAccountNoticesService {
  private readonly logger = new Logger(ProfessionalAccountNoticesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Le avisa al profesional que su cuenta de MercadoPago dejó de servir
   * (ENG-257): en la campanita y por mail, con el link a "Mis cobros". Lo
   * llama la renovación del token solo cuando el estado **cambia** (con un
   * `updateMany` condicional), así que no se repite en cada corrida del job ni
   * si dos procesos fallan a la vez. Nunca tira.
   */
  async paymentAccountProblem(
    professionalId: string,
    status: PaymentAccountProblem,
    now: Date = new Date(),
  ): Promise<void> {
    const { title, body } = paymentAccountNoticeText(status);
    try {
      await this.prisma.notification.create({
        data: {
          user_id: professionalId,
          type: 'CUENTA_MERCADOPAGO',
          channel: 'IN_APP',
          payload: { status },
          sent_at: now,
        },
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo dejar el aviso de la cuenta de MercadoPago de ${professionalId}: ${String(error)}`,
      );
    }

    if (!this.email.isConfigured()) return;
    try {
      const professional = await this.prisma.professional.findUnique({
        where: { profile_id: professionalId },
        select: { first_name: true, profile: { select: { email: true } } },
      });
      if (!professional) return;
      await this.email.send({
        to: professional.profile.email,
        ...renderNoticeEmail({
          greeting: professional.first_name
            ? `Hola, ${professional.first_name}:`
            : 'Hola:',
          title,
          body,
          url: this.webUrl('/profesional/cobros'),
          label: 'Ir a Mis cobros',
        }),
        // Uno por profesional, estado y día: si el envío se reintenta o el
        // estado se repite en el día, no llega dos veces.
        idempotencyKey: `mp-account:${professionalId}:${status}:${now.toISOString().slice(0, 10)}`,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo mandar el mail de la cuenta de MercadoPago a ${professionalId}: ${String(error)}`,
      );
    }
  }

  /**
   * ENG-257: la cuenta de MercadoPago volvió a `VINCULADA` (renovó o la volvió a
   * vincular). Marca como leídos los avisos que quedaron pendientes. Nunca tira.
   */
  async paymentAccountRestored(
    professionalId: string,
    now: Date = new Date(),
  ): Promise<void> {
    try {
      await this.prisma.notification.updateMany({
        where: {
          user_id: professionalId,
          type: 'CUENTA_MERCADOPAGO',
          read_at: null,
        },
        data: { read_at: now },
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo marcar como leído el aviso de la cuenta de MercadoPago de ${professionalId}: ${String(error)}`,
      );
    }
  }

  /**
   * Avisa a los administradores (activos) que las cuentas de MercadoPago de
   * uno o más profesionales quedaron revocadas o con error (ENG-259): **un solo
   * aviso por administrador** por corrida del job, aunque fallen varias cuentas.
   * Con una sola cuenta el aviso lleva al detalle del profesional; con varias,
   * es un resumen. Mismo disparo que `paymentAccountProblem`: solo cuando el
   * estado cambia. **Nunca tira.**
   */
  async notifyAdminsPaymentAccountProblems(
    problems: readonly AdminPaymentAccountProblem[],
    now: Date = new Date(),
  ): Promise<void> {
    if (problems.length === 0) return;
    try {
      const admins = await this.prisma.profile.findMany({
        where: { role: 'ADMINISTRADOR', deleted_at: null },
        select: { id: true },
      });
      if (admins.length === 0) return;
      const professionals = await this.prisma.professional.findMany({
        where: { profile_id: { in: problems.map((p) => p.professionalId) } },
        select: { profile_id: true, first_name: true, last_name: true },
      });
      const names = new Map(
        professionals.map((p) => [
          p.profile_id,
          `${p.first_name} ${p.last_name}`.trim(),
        ]),
      );
      const accounts = problems.map((p) => ({
        status: p.status,
        professionalId: p.professionalId,
        professional: names.get(p.professionalId),
      }));
      const payload =
        accounts.length === 1 ? accounts[0] : { accounts: accounts };
      // Sin `appointment_id`: cada administrador necesita su propio aviso.
      await this.prisma.notification.createMany({
        data: admins.map((admin) => ({
          user_id: admin.id,
          type: 'CUENTA_MERCADOPAGO_ADMIN' as const,
          channel: 'IN_APP' as const,
          payload,
          sent_at: now,
        })),
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo avisar a los administradores de ${problems.length} cuenta(s) de MercadoPago: ${String(error)}`,
      );
    }
  }

  /** Le avisa al profesional que su matrícula se validó o se rechazó. */
  async licenseDecided(
    professionalId: string,
    decision: LicenseDecisionNotice,
    reason: string | null,
  ): Promise<void> {
    if (!this.email.isConfigured()) return;
    try {
      const professional = await this.prisma.professional.findUnique({
        where: { profile_id: professionalId },
        select: { first_name: true, profile: { select: { email: true } } },
      });
      if (!professional) return;

      const greeting = professional.first_name
        ? `Hola, ${professional.first_name}:`
        : 'Hola:';
      const rendered =
        decision === 'VALIDADO'
          ? renderNoticeEmail({
              greeting,
              title: 'Tu matrícula fue validada',
              body: 'Revisamos tu matrícula y ya aparecés en el catálogo de MediConnect. Para que los pacientes te puedan reservar, revisá que tu perfil tenga precio y tu agenda tenga horarios.',
              url: this.webUrl('/profesional'),
              label: 'Ir a mi panel',
            })
          : renderNoticeEmail({
              greeting,
              title: 'No pudimos validar tu matrícula',
              body: `Revisamos tu matrícula y no la pudimos validar. Motivo: ${reason ? sinPuntoFinal(reason) : 'sin detalle'}. Mientras tanto tu perfil no aparece en el catálogo. Si creés que hay un error, comunicate con el equipo de MediConnect.`,
              url: null,
              label: '',
            });

      await this.email.send({
        to: professional.profile.email,
        ...rendered,
        // Una decisión por profesional: si el envío se reintenta, no llega dos veces.
        idempotencyKey: `license:${professionalId}:${decision}`,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo avisar la decisión de matrícula a ${professionalId}: ${String(error)}`,
      );
    }
  }

  /**
   * Le avisa al profesional que el administrador lo suspendió (ENG-241), con
   * el motivo y qué pasó con sus turnos.
   */
  async suspended(
    professionalId: string,
    reason: string,
    turnos: { refunded: number; cancelled: number },
    now: Date,
  ): Promise<void> {
    const total = turnos.refunded + turnos.cancelled;
    // Una clave por suspensión: si se suspende otra vez después de reactivarlo,
    // es otro aviso.
    await this.sendTo(
      professionalId,
      `suspended:${professionalId}:${now.toISOString()}`,
      (greeting) =>
        renderNoticeEmail({
          greeting,
          title: 'Suspendimos tu cuenta de MediConnect',
          body: `Suspendimos tu cuenta. Motivo: ${sinPuntoFinal(reason)}. Mientras esté suspendida no aparecés en el catálogo y no podés recibir turnos.${
            total > 0
              ? ` Cancelamos tus ${total === 1 ? 'turno pendiente' : `${total} turnos pendientes`} y les avisamos a los pacientes; a los que ya habían pagado les devolvemos el 100 %.`
              : ''
          } Si creés que hay un error, comunicate con el equipo de MediConnect.`,
          url: null,
          label: '',
        }),
    );
  }

  /** Le avisa al profesional que el administrador lo reactivó (ENG-241). */
  async reactivated(professionalId: string, now: Date): Promise<void> {
    await this.sendTo(
      professionalId,
      `reactivated:${professionalId}:${now.toISOString()}`,
      (greeting) =>
        renderNoticeEmail({
          greeting,
          title: 'Reactivamos tu cuenta de MediConnect',
          body: 'Tu cuenta está activa otra vez: volvés a aparecer en el catálogo y los pacientes te pueden reservar. Revisá que tu agenda tenga horarios.',
          url: this.webUrl('/profesional/agenda'),
          label: 'Ir a mi agenda',
        }),
    );
  }

  /**
   * ENG-210 (ADR-019 §5): le avisa que quedó una deuda a su cargo porque la
   * plataforma cubrió un reembolso que su cuenta no pudo devolver.
   */
  async debtRegistered(
    professionalId: string,
    debt: {
      id: string;
      amount: number;
      delistAt: Date;
      recoveryCapPercent: number;
    },
  ): Promise<void> {
    const amount = formatAmount(debt.amount) ?? 'un monto';
    const delistDate = LONG_DATE.format(debt.delistAt);
    // Una por deuda: si el job la registra dos veces, el mail llega una.
    await this.sendTo(professionalId, `debt:${debt.id}`, (greeting) =>
      renderNoticeEmail({
        greeting,
        title: 'Tenés un saldo pendiente con MediConnect',
        body: `No pudimos hacer el reembolso de un turno porque tu cuenta de MercadoPago no tenía saldo, así que se lo pagamos nosotros al paciente. Quedó un saldo a tu cargo de ${amount}. Lo vamos a descontar de tus próximos cobros, hasta el ${debt.recoveryCapPercent} % de cada uno, o lo podés saldar antes comunicándote con el equipo de MediConnect. Si el ${delistDate} sigue pendiente, tu perfil deja de aparecer en el catálogo hasta que lo saldes.`,
        url: this.webUrl('/profesional/cobros'),
        label: 'Ver mis cobros',
      }),
    );
  }

  /** Arma el saludo, manda el mail y loguea si falla. Nunca tira. */
  private async sendTo(
    professionalId: string,
    idempotencyKey: string,
    render: (greeting: string) => ReturnType<typeof renderNoticeEmail>,
  ): Promise<void> {
    if (!this.email.isConfigured()) return;
    try {
      const professional = await this.prisma.professional.findUnique({
        where: { profile_id: professionalId },
        select: { first_name: true, profile: { select: { email: true } } },
      });
      if (!professional) return;
      const greeting = professional.first_name
        ? `Hola, ${professional.first_name}:`
        : 'Hola:';
      await this.email.send({
        to: professional.profile.email,
        ...render(greeting),
        idempotencyKey,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo mandar el aviso de cuenta a ${professionalId}: ${String(error)}`,
      );
    }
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
