import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import type { payment_account_status } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import type { CheckoutOrigin } from './dto/create-checkout.dto';
import {
  MERCADOPAGO_API_URL,
  MERCADOPAGO_AUTH_URL,
  OAUTH_STATE_TTL_MINUTES,
  REQUEST_TIMEOUT_MS,
  TOKEN_REFRESH_WINDOW_DAYS,
} from './mercadopago.config';
import { MercadoPagoService } from './mercadopago.service';
import { MercadoPagoTokenCipher } from './mercadopago-token-cipher';
import { splitPilotIds } from './split-rules';

/** Lo que ve el profesional de su cuenta de cobro. Nunca incluye tokens. */
export interface PaymentAccountView {
  /** Si este entorno tiene configurada la vinculación (credenciales y clave). */
  available: boolean;
  status:
    | 'SIN_VINCULAR'
    | Exclude<payment_account_status, 'DESVINCULADA' | 'PENDIENTE'>;
  mpUserId: string | null;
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
export type LinkOutcome = 'ok' | 'cancelado' | 'vencido' | 'en-uso' | 'error';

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
 * MercadoPago ya no acepta el refresh token, la cuenta pasa a `REVOCADA`.
 */
@Injectable()
export class MercadoPagoAccountService {
  private readonly logger = new Logger(MercadoPagoAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mercadopago: MercadoPagoService,
    private readonly cipher: MercadoPagoTokenCipher,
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
    const upcomingSplitAppointments = await this.prisma.appointment.count({
      where: {
        professional_id: professionalId,
        status: { in: ['CONFIRMADO', 'A_REPROGRAMAR'] },
        scheduled_at: { gte: now },
        payment: { model: 'SPLIT', status: 'APROBADO' },
      },
    });
    return {
      available: this.isAvailable(),
      status,
      mpUserId: linked ? (row?.mp_user_id ?? null) : null,
      linkedAt: linked ? (row?.linked_at ?? null) : null,
      liveMode: linked ? (row?.live_mode ?? null) : null,
      upcomingSplitAppointments,
    };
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

    await this.prisma.$transaction([
      this.prisma.professionalPaymentAccount.update({
        where: { professional_id: professionalId },
        data: {
          status: 'VINCULADA',
          mp_user_id: mpUserId,
          ...this.tokenData(professionalId, tokens, now),
          linked_at: now,
          last_error: null,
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
    return this.returnUrl(origen, 'ok');
  }

  /** Desvincula: borra los tokens y deja registro. La fila queda como historial. */
  async unlink(professionalId: string): Promise<PaymentAccountView> {
    await this.assertProfessional(professionalId);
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
      const result = await this.refreshOne(professionalId, now);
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
    for (const { professional_id } of due) {
      const result = await this.refreshOne(professional_id, now);
      summary[result === 'refreshed' ? 'refreshed' : result] += 1;
    }
    return summary;
  }

  private async refreshOne(
    professionalId: string,
    now: Date,
  ): Promise<'refreshed' | 'revoked' | 'failed'> {
    const row = await this.prisma.professionalPaymentAccount.findUnique({
      where: { professional_id: professionalId },
      select: { refresh_token_enc: true },
    });
    if (!row?.refresh_token_enc) return 'failed';

    try {
      const refreshToken = this.cipher.decrypt(
        professionalId,
        'refresh_token',
        row.refresh_token_enc,
      );
      const tokens = await this.requestToken({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
      await this.prisma.professionalPaymentAccount.update({
        where: { professional_id: professionalId },
        data: {
          status: 'VINCULADA',
          ...this.tokenData(professionalId, tokens, now),
          last_refreshed_at: now,
          last_error: null,
        },
      });
      return 'refreshed';
    } catch (error) {
      // 400 `invalid_grant`: el profesional revocó el permiso o el refresh token
      // ya no sirve. Cualquier otra cosa (caída, 5xx) se reintenta mañana.
      const revoked = error instanceof OAuthError && error.status === 400;
      this.logger.warn(
        `No se pudo renovar el token de MercadoPago del profesional ${professionalId}: ${describe(error)}`,
      );
      await this.prisma.professionalPaymentAccount.update({
        where: { professional_id: professionalId },
        data: {
          status: revoked ? 'REVOCADA' : 'ERROR',
          last_error: describe(error).slice(0, 200),
        },
      });
      return revoked ? 'revoked' : 'failed';
    }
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
    detail: string,
  ) {
    super(`MercadoPago OAuth respondió ${status}: ${detail}`);
    this.name = 'OAuthError';
  }
}

function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
