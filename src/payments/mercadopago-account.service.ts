import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';
import { createHash, randomBytes } from 'node:crypto';
import type { payment_account_status } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import type { CheckoutOrigin } from './dto/create-checkout.dto';
import {
  MERCADOPAGO_API_URL,
  MERCADOPAGO_AUTH_URL,
  OAUTH_STATE_TTL_MINUTES,
  REFRESH_FAILURES_BEFORE_ERROR,
  REQUEST_TIMEOUT_MS,
  TOKEN_REFRESH_WINDOW_DAYS,
} from './mercadopago.config';
import { MercadoPagoService } from './mercadopago.service';
import { MercadoPagoTokenCipher } from './mercadopago-token-cipher';
import {
  type AdminPaymentAccountProblem,
  ProfessionalAccountNoticesService,
} from '../notifications/professional-account-notices.service';
import { splitPilotIds } from './split-rules';

/** Lo que ve el profesional de su cuenta de cobro. Nunca incluye tokens. */
export interface PaymentAccountView {
  /** Si este entorno tiene configurada la vinculación (credenciales y clave). */
  available: boolean;
  status:
    | 'SIN_VINCULAR'
    | Exclude<payment_account_status, 'DESVINCULADA' | 'PENDIENTE'>;
  mpUserId: string | null;
  /** Titular de la cuenta, para que el profesional la reconozca. */
  holderName: string | null;
  /** Email del titular, enmascarado (`ju***@gmail.com`). */
  holderEmail: string | null;
  linkedAt: Date | null;
  /** `false` si es una cuenta o un token de prueba. */
  liveMode: boolean | null;
  /**
   * Turnos pagados con split que todavía se pueden cancelar (ENG-256). Si
   * desvincula con alguno, lo que se le devuelva al paciente le queda como deuda.
   */
  upcomingSplitAppointments: number;
}

/**
 * El pago es `SPLIT` y el profesional ya no tiene una cuenta que sirva:
 * desvinculó, MercadoPago le revocó el permiso o nunca vinculó (ENG-256).
 * Reintentar no lo arregla, a diferencia de una caída de MercadoPago.
 */
export class NoPaymentAccountError extends ServiceUnavailableException {
  constructor() {
    super(
      'El profesional no tiene una cuenta de MercadoPago vinculada que sirva para este pago.',
    );
  }
}

/** Cómo terminó la vuelta de MercadoPago: va en `?vinculacion=` de la pantalla. */
/**
 * `turnos-pendientes` (ENG-261): quiso cambiar a otra cuenta teniendo turnos
 * pagados con la actual que todavía se pueden cancelar.
 */
export type LinkOutcome =
  | 'ok'
  | 'cancelado'
  | 'vencido'
  | 'en-uso'
  | 'turnos-pendientes'
  | 'error';

/** Respuesta de `POST /oauth/token`. */
interface OAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  user_id: number;
  public_key?: string;
  live_mode?: boolean;
  expires_in: number;
}

/** Resultado del job de renovación. */
export interface TokenRefreshSummary {
  refreshed: number;
  revoked: number;
  failed: number;
}

const APP_SCHEME = 'mediconnect';
const WEB_RETURN_PATH = '/profesional/cobros';
const APP_RETURN_PATH = 'cobros';

/**
 * ENG-209 — Vinculación de la cuenta de MercadoPago del profesional por OAuth
 * (ADR-019, punto 3), probada en sandbox en ENG-238.
 *
 * 1. `startLink`: guarda un `state` de un solo uso (como hash) y un verifier PKCE
 *    (cifrado), y devuelve la URL de autorización de MercadoPago.
 * 2. MercadoPago vuelve a `GET /payments/mercadopago/oauth/callback` con `code`
 *    y `state`. Ese endpoint es público: lo que identifica al profesional es el
 *    `state`, que solo conoce quien empezó la vinculación.
 * 3. `completeLink` canjea el `code`, guarda los tokens cifrados y redirige a la
 *    web o a la app con el resultado.
 *
 * Los tokens se renuevan con el refresh token antes de vencer (job diario). Si
 * MercadoPago ya no acepta el refresh token (`invalid_grant`), la cuenta pasa a
 * `REVOCADA`; después de varias caídas seguidas, a `ERROR` (ENG-257).
 */
@Injectable()
export class MercadoPagoAccountService {
  private readonly logger = new Logger(MercadoPagoAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mercadopago: MercadoPagoService,
    private readonly cipher: MercadoPagoTokenCipher,
    private readonly notices: ProfessionalAccountNoticesService,
  ) {}

  /**
   * ENG-210 (ADR-019 §9): si el cobro ya es con split. Apagado por default: se
   * prende cuando los profesionales de la demo vincularon su cuenta. Con el
   * flag apagado todo sigue cobrando en la cuenta de la plataforma.
   */
  isSplitEnabled(): boolean {
    return this.config.get<string>('PAYMENTS_SPLIT_ENABLED') === 'true';
  }

  /**
   * Si el profesional está en la prueba piloto (`PAYMENTS_SPLIT_PILOT_PROFESSIONALS`):
   * cobra con split aunque el flag general esté apagado.
   */
  isSplitPilot(professionalId: string): boolean {
    return splitPilotIds(
      this.config.get<string>('PAYMENTS_SPLIT_PILOT_PROFESSIONALS'),
    ).has(professionalId);
  }

  /**
   * Con qué cobrar en nombre del profesional: su token vigente y su `user_id` de
   * MercadoPago (el `collector_id` del pago). `null` si no tiene una cuenta que
   * sirva.
   */
  async getCharger(
    professionalId: string,
    now: Date = new Date(),
  ): Promise<{ accessToken: string; mpUserId: string } | null> {
    const accessToken = await this.getAccessToken(professionalId, now);
    if (!accessToken) return null;
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
      select: { mp_user_id: true },
    });
    return row?.mp_user_id ? { accessToken, mpUserId: row.mp_user_id } : null;
  }

  /**
   * El token con el que hay que hablarle a MercadoPago de un pago nuestro:
   * `undefined` (el de la plataforma) si es `CENTRALIZADO`, el del profesional
   * si es `SPLIT`. Un pago con split es del profesional: con el token de la
   * plataforma MercadoPago no lo encuentra. Tira si el profesional ya no tiene
   * un token que sirva: quien llama lo trata como un fallo del proveedor.
   */
  async tokenForPayment(paymentId: string): Promise<string | undefined> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        model: true,
        appointment: { select: { professional_id: true } },
      },
    });
    if (payment?.model !== 'SPLIT') return undefined;
    const token = await this.getAccessToken(
      payment.appointment.professional_id,
    );
    if (!token) {
      // Sigue vinculada: falló la renovación y el token venció. Puede volver a
      // andar, así que se reintenta. Si no, no hay con qué (ENG-256).
      const row = await this.prisma.professionalPaymentAccount.findUnique({
        where: { professional_id: payment.appointment.professional_id },
        select: { status: true, access_token_enc: true },
      });
      if (
        row?.access_token_enc &&
        (row.status === 'VINCULADA' || row.status === 'ERROR')
      ) {
        throw new ServiceUnavailableException(
          'No se pudo renovar el token de MercadoPago del profesional.',
        );
      }
      throw new NoPaymentAccountError();
    }
    return token;
  }

  /** Credenciales de la app de la plataforma y clave de cifrado. */
  isAvailable(): boolean {
    return (
      Boolean(this.config.get<string>('MERCADOPAGO_CLIENT_ID')) &&
      Boolean(this.config.get<string>('MERCADOPAGO_CLIENT_SECRET')) &&
      Boolean(this.config.get<string>('MERCADOPAGO_OAUTH_REDIRECT_URI')) &&
      this.cipher.enabled
    );
  }

  async getStatus(
    professionalId: string,
    now: Date = new Date(),
  ): Promise<PaymentAccountView> {
    await this.assertProfessional(professionalId);
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
      select: {
        status: true,
        mp_user_id: true,
        holder_name: true,
        holder_email_masked: true,
        linked_at: true,
        live_mode: true,
      },
    });
    // `PENDIENTE` es una primera vinculación empezada y no terminada. Si ya había
    // una cuenta, empezar otra no cambia el estado: se sigue viendo esa.
    const status =
      !row || row.status === 'DESVINCULADA' || row.status === 'PENDIENTE'
        ? 'SIN_VINCULAR'
        : row.status;
    const linked = status !== 'SIN_VINCULAR';
    const upcomingSplitAppointments = await this.countUpcomingSplit(
      professionalId,
      now,
    );
    return {
      available: this.isAvailable(),
      status,
      mpUserId: linked ? (row?.mp_user_id ?? null) : null,
      holderName: linked ? (row?.holder_name ?? null) : null,
      holderEmail: linked ? (row?.holder_email_masked ?? null) : null,
      linkedAt: linked ? (row?.linked_at ?? null) : null,
      liveMode: linked ? (row?.live_mode ?? null) : null,
      upcomingSplitAppointments,
    };
  }

  /**
   * Turnos por venir cobrados con split: si se cancelan, el reembolso sale de
   * la cuenta de MercadoPago del profesional con su token.
   */
  private countUpcomingSplit(professionalId: string, now: Date) {
    return this.prisma.appointment.count({
      where: {
        professional_id: professionalId,
        status: { in: ['CONFIRMADO', 'A_REPROGRAMAR'] },
        scheduled_at: { gte: now },
        payment: { model: 'SPLIT', status: 'APROBADO' },
      },
    });
  }

  /** Paso 1: la URL de autorización de MercadoPago. */
  async startLink(
    professionalId: string,
    origen: CheckoutOrigin = 'web',
    now: Date = new Date(),
  ): Promise<{ url: string }> {
    await this.assertProfessional(professionalId);
    this.assertAvailable();

    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const pending = {
      oauth_state_hash: hashState(state),
      oauth_verifier_enc: this.cipher.encrypt(
        professionalId,
        'oauth_verifier',
        verifier,
      ),
      oauth_return_to: origen,
      oauth_started_at: now,
    };
    // Si ya tiene una cuenta vinculada, la fila conserva su estado: hasta que
    // vuelva de MercadoPago sigue cobrando con la cuenta anterior.
    await this.prisma.professionalPaymentAccount.upsert({
      where: { professional_id: professionalId },
      create: {
        professional_id: professionalId,
        status: 'PENDIENTE',
        ...pending,
      },
      update: pending,
    });

    const url = new URL(MERCADOPAGO_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.config.getOrThrow<string>('MERCADOPAGO_CLIENT_ID'),
      response_type: 'code',
      platform_id: 'mp',
      state,
      redirect_uri: this.config.getOrThrow<string>(
        'MERCADOPAGO_OAUTH_REDIRECT_URI',
      ),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.toString() };
  }

  /**
   * Paso 3: la vuelta de MercadoPago. Nunca tira: siempre devuelve adónde
   * redirigir, con el resultado en la URL. Un `state` desconocido vuelve a la web
   * (no se sabe de dónde vino).
   */
  async completeLink(
    query: { code?: string; state?: string; error?: string },
    now: Date = new Date(),
  ): Promise<string> {
    const row = query.state
      ? await this.prisma.professionalPaymentAccount.findUnique({
          where: { oauth_state_hash: hashState(query.state) },
        })
      : null;
    if (!row || !row.oauth_started_at || !row.oauth_verifier_enc) {
      return this.returnUrl('web', 'vencido');
    }

    const professionalId = row.professional_id;
    const origen = row.oauth_return_to === 'app' ? 'app' : 'web';
    // El `state` es de un solo uso: se borra antes de canjear el code.
    await this.prisma.professionalPaymentAccount.update({
      where: { professional_id: professionalId },
      data: {
        oauth_state_hash: null,
        oauth_verifier_enc: null,
        oauth_return_to: null,
        oauth_started_at: null,
      },
    });

    const age = now.getTime() - row.oauth_started_at.getTime();
    if (age > OAUTH_STATE_TTL_MINUTES * 60_000) {
      return this.returnUrl(origen, 'vencido');
    }
    if (!query.code || query.error) {
      return this.returnUrl(origen, 'cancelado');
    }

    let tokens: OAuthTokenResponse;
    try {
      const verifier = this.cipher.decrypt(
        professionalId,
        'oauth_verifier',
        row.oauth_verifier_enc,
      );
      tokens = await this.requestToken({
        grant_type: 'authorization_code',
        code: query.code,
        redirect_uri: this.config.getOrThrow<string>(
          'MERCADOPAGO_OAUTH_REDIRECT_URI',
        ),
        code_verifier: verifier,
      });
    } catch (error) {
      this.logger.error(
        `No se pudo canjear el code de MercadoPago del profesional ${professionalId}: ${describe(error)}`,
      );
      return this.returnUrl(origen, 'error');
    }

    const mpUserId = String(tokens.user_id);
    const taken = await this.prisma.professionalPaymentAccount.findFirst({
      where: {
        mp_user_id: mpUserId,
        status: { in: ['VINCULADA', 'ERROR'] },
        NOT: { professional_id: professionalId },
      },
      select: { professional_id: true },
    });
    if (taken) {
      return this.returnUrl(origen, 'en-uso');
    }
    // ENG-261: los turnos pagados con split se reembolsan con el token de la
    // cuenta que cobró. Si se reemplaza por otra, esos reembolsos ya no salen
    // por MercadoPago. Una cuenta revocada o desvinculada sí se puede cambiar:
    // con ella tampoco se podía devolver nada.
    if (
      row.mp_user_id &&
      row.mp_user_id !== mpUserId &&
      (row.status === 'VINCULADA' || row.status === 'ERROR') &&
      (await this.countUpcomingSplit(professionalId, now)) > 0
    ) {
      return this.returnUrl(origen, 'turnos-pendientes');
    }

    // Si MercadoPago no lo devuelve, se vincula igual y se ve el número.
    const holder = await this.fetchHolder(professionalId, tokens.access_token);
    await this.prisma.$transaction([
      this.prisma.professionalPaymentAccount.update({
        where: { professional_id: professionalId },
        data: {
          status: 'VINCULADA',
          mp_user_id: mpUserId,
          holder_name: holder?.name ?? null,
          holder_email_masked: holder?.emailMasked ?? null,
          ...this.tokenData(professionalId, tokens, now),
          linked_at: now,
          last_error: null,
          refresh_failures: 0,
        },
      }),
      this.prisma.auditLog.create({
        data: {
          actor_id: professionalId,
          action: 'MERCADOPAGO_VINCULADA',
          resource_type: 'professional_payment_accounts',
          resource_id: professionalId,
          metadata: {
            mp_user_id: mpUserId,
            live_mode: tokens.live_mode ?? null,
          },
        },
      }),
    ]);
    // ENG-257: el aviso de cuenta revocada o con error ya no corre.
    await this.notices.paymentAccountRestored(professionalId, now);
    return this.returnUrl(origen, 'ok');
  }

  /**
   * Desvincula: borra los tokens y deja registro. La fila queda como historial.
   *
   * ENG-261: no deja desvincular con turnos pagados con split que todavía se
   * pueden cancelar. Sin el token, su reembolso no sale por MercadoPago y hay que
   * devolverlo a mano (ENG-256). Con el turno ya atendido o cancelado, sí.
   */
  async unlink(
    professionalId: string,
    now: Date = new Date(),
  ): Promise<PaymentAccountView> {
    await this.assertProfessional(professionalId);
    const pendientes = await this.countUpcomingSplit(professionalId, now);
    if (pendientes > 0) {
      throw new ConflictException(
        pendientes === 1
          ? 'Tenés 1 turno pagado que todavía se puede cancelar. Vas a poder desvincular la cuenta cuando ese turno pase o se cancele.'
          : `Tenés ${pendientes} turnos pagados que todavía se pueden cancelar. Vas a poder desvincular la cuenta cuando esos turnos pasen o se cancelen.`,
      );
    }
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
      select: { status: true, mp_user_id: true },
    });
    if (row && row.status !== 'DESVINCULADA') {
      await this.prisma.$transaction([
        this.prisma.professionalPaymentAccount.update({
          where: { professional_id: professionalId },
          data: {
            status: 'DESVINCULADA',
            access_token_enc: null,
            refresh_token_enc: null,
            holder_name: null,
            holder_email_masked: null,
            public_key: null,
            token_expires_at: null,
            oauth_state_hash: null,
            oauth_verifier_enc: null,
            oauth_return_to: null,
            oauth_started_at: null,
          },
        }),
        this.prisma.auditLog.create({
          data: {
            actor_id: professionalId,
            action: 'MERCADOPAGO_DESVINCULADA',
            resource_type: 'professional_payment_accounts',
            resource_id: professionalId,
            ...(row.mp_user_id && { metadata: { mp_user_id: row.mp_user_id } }),
          },
        }),
      ]);
    }
    return this.getStatus(professionalId);
  }

  /**
   * El access token vigente del profesional, para cobrar en su nombre (ENG-210).
   * Si vence en menos de un día, lo renueva antes. `null` si no tiene una cuenta
   * que sirva para cobrar.
   */
  async getAccessToken(
    professionalId: string,
    now: Date = new Date(),
  ): Promise<string | null> {
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
    });
    if (
      !row ||
      !row.mp_user_id ||
      !row.access_token_enc ||
      !['VINCULADA', 'ERROR'].includes(row.status)
    ) {
      return null;
    }
    const soon = new Date(now.getTime() + 24 * 3_600_000);
    if (row.token_expires_at && row.token_expires_at <= soon) {
      const adminProblems: AdminPaymentAccountProblem[] = [];
      const result = await this.refreshOne(professionalId, now, adminProblems);
      await this.notices.notifyAdminsPaymentAccountProblems(adminProblems, now);
      if (result === 'refreshed') return this.readAccessToken(professionalId);
      // Una caída de MercadoPago al renovar no invalida el token actual: si
      // todavía no venció, sirve. Revocado, no.
      if (result === 'failed' && row.token_expires_at > now) {
        return this.cipher.decrypt(
          professionalId,
          'access_token',
          row.access_token_enc,
        );
      }
      return null;
    }
    return this.cipher.decrypt(
      professionalId,
      'access_token',
      row.access_token_enc,
    );
  }

  private async readAccessToken(
    professionalId: string,
  ): Promise<string | null> {
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
      select: { access_token_enc: true },
    });
    return row?.access_token_enc
      ? this.cipher.decrypt(
          professionalId,
          'access_token',
          row.access_token_enc,
        )
      : null;
  }

  /** Job diario: renueva los tokens que vencen en los próximos 30 días. */
  async refreshExpiring(now: Date = new Date()): Promise<TokenRefreshSummary> {
    const summary: TokenRefreshSummary = {
      refreshed: 0,
      revoked: 0,
      failed: 0,
    };
    if (!this.isAvailable()) return summary;

    const limit = new Date(
      now.getTime() + TOKEN_REFRESH_WINDOW_DAYS * 86_400_000,
    );
    const due = await this.prisma.professionalPaymentAccount.findMany({
      where: {
        status: { in: ['VINCULADA', 'ERROR'] },
        refresh_token_enc: { not: null },
        token_expires_at: { lte: limit },
      },
      select: { professional_id: true },
      take: 100,
    });
    const adminProblems: AdminPaymentAccountProblem[] = [];
    for (const { professional_id } of due) {
      const result = await this.refreshOne(professional_id, now, adminProblems);
      summary[result === 'refreshed' ? 'refreshed' : result] += 1;
    }
    // ENG-259: un solo resumen a los administradores, aunque fallen varias.
    await this.notices.notifyAdminsPaymentAccountProblems(adminProblems, now);
    return summary;
  }

  /**
   * Renueva el token de un profesional. Las cuentas que **cambian** a
   * `REVOCADA` o `ERROR` se suman a `adminProblems`, para que quien llama les
   * mande a los administradores un solo aviso (ENG-259).
   */
  private async refreshOne(
    professionalId: string,
    now: Date,
    adminProblems: AdminPaymentAccountProblem[],
  ): Promise<'refreshed' | 'revoked' | 'failed'> {
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
      select: { refresh_token_enc: true, status: true, mp_user_id: true },
    });
    if (!row?.refresh_token_enc) return 'failed';
    if (!this.isAvailable()) {
      this.reportConfigProblem(professionalId, 'faltan credenciales o clave');
      return 'failed';
    }

    let refreshToken: string;
    let accessToken: string;
    try {
      refreshToken = this.cipher.decrypt(
        professionalId,
        'refresh_token',
        row.refresh_token_enc,
      );
    } catch (error) {
      // La clave de cifrado falta o cambió: es nuestra, no de la cuenta del
      // profesional. No se marca ni se avisa.
      this.reportConfigProblem(professionalId, describe(error));
      return 'failed';
    }

    try {
      const tokens = await this.requestToken({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
      accessToken = tokens.access_token;
      await this.prisma.professionalPaymentAccount.update({
        where: { professional_id: professionalId },
        data: {
          status: 'VINCULADA',
          ...this.tokenData(professionalId, tokens, now),
          last_refreshed_at: now,
          last_error: null,
          refresh_failures: 0,
        },
      });
    } catch (error) {
      return this.refreshFailed(professionalId, error, now, adminProblems);
    }
    if (row.status !== 'VINCULADA') {
      await this.notices.paymentAccountRestored(professionalId, now);
    }
    await this.refreshHolder(professionalId, row.mp_user_id, accessToken);
    return 'refreshed';
  }

  /**
   * ENG-257: qué hacer con un refresh que falló. Los cambios de estado son
   * condicionales (`updateMany`): si el job y un checkout fallan a la vez, solo
   * el que cambia la fila avisa.
   */
  private async refreshFailed(
    professionalId: string,
    error: unknown,
    now: Date,
    adminProblems: AdminPaymentAccountProblem[],
  ): Promise<'revoked' | 'failed'> {
    const lastError = describe(error).slice(0, 200);
    const kind = refreshErrorKind(error);
    if (kind === 'config') {
      // `client_secret` mal configurado: fallarían todas las cuentas a la vez.
      this.reportConfigProblem(professionalId, lastError);
      return 'failed';
    }
    this.logger.warn(
      `No se pudo renovar el token de MercadoPago del profesional ${professionalId}: ${lastError}`,
    );
    const accounts = this.prisma.professionalPaymentAccount;

    if (kind === 'revoked') {
      const { count } = await accounts.updateMany({
        where: {
          professional_id: professionalId,
          status: { in: ['VINCULADA', 'ERROR'] },
        },
        data: { status: 'REVOCADA', last_error: lastError },
      });
      if (count === 1) {
        await this.notices.paymentAccountProblem(
          professionalId,
          'REVOCADA',
          now,
        );
        adminProblems.push({ professionalId, status: 'REVOCADA' });
      }
      return 'revoked';
    }

    // Caída, timeout o 5xx: se reintenta. Pasa a `ERROR` recién después de
    // varias seguidas.
    const { refresh_failures } = await accounts.update({
      where: { professional_id: professionalId },
      data: { last_error: lastError, refresh_failures: { increment: 1 } },
      select: { refresh_failures: true },
    });
    if (refresh_failures >= REFRESH_FAILURES_BEFORE_ERROR) {
      const { count } = await accounts.updateMany({
        where: { professional_id: professionalId, status: 'VINCULADA' },
        data: { status: 'ERROR' },
      });
      if (count === 1) {
        await this.notices.paymentAccountProblem(professionalId, 'ERROR', now);
        adminProblems.push({ professionalId, status: 'ERROR' });
      }
    }
    return 'failed';
  }

  /** Un problema de configuración nuestro: log y Sentry, sin tocar la cuenta. */
  private reportConfigProblem(professionalId: string, detail: string): void {
    const message = `No se pudo renovar el token de MercadoPago del profesional ${professionalId} por un problema de configuración: ${detail}`;
    this.logger.error(message);
    Sentry.captureMessage(message, 'error');
  }

  private tokenData(
    professionalId: string,
    tokens: OAuthTokenResponse,
    now: Date,
  ) {
    return {
      access_token_enc: this.cipher.encrypt(
        professionalId,
        'access_token',
        tokens.access_token,
      ),
      refresh_token_enc: this.cipher.encrypt(
        professionalId,
        'refresh_token',
        tokens.refresh_token,
      ),
      public_key: tokens.public_key ?? null,
      live_mode: tokens.live_mode ?? null,
      token_expires_at: new Date(now.getTime() + tokens.expires_in * 1000),
    };
  }

  /**
   * El titular de la cuenta (`GET /users/me` con su token), para mostrarle al
   * profesional cuál vinculó. MercadoPago no expone el CVU ni el alias. Nunca
   * corta la vinculación ni la renovación: si falla, `null`.
   */
  private async fetchHolder(
    professionalId: string,
    accessToken: string,
  ): Promise<{ name: string | null; emailMasked: string | null } | null> {
    const baseUrl =
      this.config.get<string>('MERCADOPAGO_API_URL') ?? MERCADOPAGO_API_URL;
    try {
      const response = await fetch(`${baseUrl}/users/me`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const user = JSON.parse(await response.text()) as MercadoPagoUser;
      const name = holderName(user);
      const emailMasked = maskEmail(user.email);
      return name || emailMasked ? { name, emailMasked } : null;
    } catch (error) {
      this.logger.warn(
        `No se pudo leer el titular de la cuenta de MercadoPago del profesional ${professionalId}: ${describe(error)}`,
      );
      return null;
    }
  }

  /**
   * Actualiza el titular si cambió (y completa las cuentas vinculadas antes de
   * que existiera). Si MercadoPago no lo devuelve, queda el que había.
   *
   * Va **después** de guardar el token renovado: la consulta puede tardar, y un
   * reinicio en el medio perdería el token nuevo. Solo escribe si la cuenta sigue
   * vinculada y es la misma: en el medio la pudo desvincular o cambiar. Nunca tira.
   */
  private async refreshHolder(
    professionalId: string,
    mpUserId: string | null,
    accessToken: string,
  ): Promise<void> {
    const holder = await this.fetchHolder(professionalId, accessToken);
    if (!holder) return;
    try {
      await this.prisma.professionalPaymentAccount.updateMany({
        where: {
          professional_id: professionalId,
          mp_user_id: mpUserId,
          status: 'VINCULADA',
        },
        data: {
          holder_name: holder.name,
          holder_email_masked: holder.emailMasked,
        },
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo guardar el titular de la cuenta de MercadoPago del profesional ${professionalId}: ${describe(error)}`,
      );
    }
  }

  /**
   * `POST /oauth/token`. En sandbox pide credenciales de prueba
   * (`test_token=true`): con un token `APP_USR-` de un usuario de prueba la API de
   * pagos responde 401 (ENG-238).
   */
  private async requestToken(
    params: Record<string, string>,
  ): Promise<OAuthTokenResponse> {
    const baseUrl =
      this.config.get<string>('MERCADOPAGO_API_URL') ?? MERCADOPAGO_API_URL;
    const body = new URLSearchParams({
      client_id: this.config.getOrThrow<string>('MERCADOPAGO_CLIENT_ID'),
      client_secret: this.config.getOrThrow<string>(
        'MERCADOPAGO_CLIENT_SECRET',
      ),
      ...params,
      test_token: String(this.mercadopago.isSandbox()),
    });
    const response = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      // El cuerpo de error de MercadoPago no trae tokens; igual se recorta.
      throw new OAuthError(response.status, text.slice(0, 150));
    }
    const data = JSON.parse(text) as Partial<OAuthTokenResponse>;
    if (
      typeof data.access_token !== 'string' ||
      typeof data.refresh_token !== 'string' ||
      typeof data.user_id !== 'number' ||
      typeof data.expires_in !== 'number'
    ) {
      throw new OAuthError(response.status, 'respuesta sin tokens');
    }
    return data as OAuthTokenResponse;
  }

  private returnUrl(origen: CheckoutOrigin, outcome: LinkOutcome): string {
    if (origen === 'app') {
      return `${APP_SCHEME}://${APP_RETURN_PATH}?vinculacion=${outcome}`;
    }
    const configured = this.config.get<string>('WEB_ORIGIN');
    let web = 'http://localhost:5173';
    try {
      if (configured && !configured.includes(',')) {
        web = new URL(configured).origin;
      }
    } catch {
      this.logger.error(`WEB_ORIGIN no es una URL única (${configured}).`);
    }
    return `${web}${WEB_RETURN_PATH}?vinculacion=${outcome}`;
  }

  private assertAvailable(): void {
    if (!this.isAvailable()) {
      throw new ServiceUnavailableException(
        'La vinculación con MercadoPago no está disponible en este entorno.',
      );
    }
  }

  private async assertProfessional(professionalId: string): Promise<void> {
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: { profile_id: true },
    });
    if (!professional) {
      throw new ForbiddenException(
        'Solo un profesional puede vincular una cuenta de cobro.',
      );
    }
  }
}

/** Error de `POST /oauth/token`, con el status de MercadoPago. */
export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`MercadoPago OAuth respondió ${status}: ${detail}`);
    this.name = 'OAuthError';
  }
}

/**
 * ENG-257: de quién es el problema de un refresh fallido.
 * - `revoked`: MercadoPago rechazó el refresh token (`invalid_grant`): el
 *   profesional revocó el permiso.
 * - `config`: rechazó las credenciales de la app (`invalid_client`, 401). Es
 *   nuestro y fallarían todas las cuentas: no se marca ni se avisa.
 * - `transient`: caída, timeout, 5xx o cualquier otra cosa: se reintenta.
 */
export function refreshErrorKind(
  error: unknown,
): 'revoked' | 'config' | 'transient' {
  if (!(error instanceof OAuthError)) return 'transient';
  if (error.detail.includes('invalid_grant')) return 'revoked';
  if (
    error.status === 401 ||
    error.detail.includes('invalid_client') ||
    /client_(id|secret)/i.test(error.detail)
  ) {
    return 'config';
  }
  return 'transient';
}

function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Lo que se usa de `GET /users/me`. */
interface MercadoPagoUser {
  first_name?: unknown;
  last_name?: unknown;
  nickname?: unknown;
  email?: unknown;
}

const clean = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';

/** Nombre y apellido del titular; si no hay, el apodo de la cuenta. */
export function holderName(user: MercadoPagoUser): string | null {
  const full = [clean(user.first_name), clean(user.last_name)]
    .filter(Boolean)
    .join(' ');
  const name = full || clean(user.nickname);
  return name ? name.slice(0, 120) : null;
}

/** `juan.perez@gmail.com` → `ju***@gmail.com`. */
export function maskEmail(email: unknown): string | null {
  const value = clean(email);
  const at = value.lastIndexOf('@');
  if (at < 1 || at === value.length - 1) return null;
  const local = value.slice(0, at);
  const visible = local.length > 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${visible}***${value.slice(at)}`.slice(0, 120);
}
