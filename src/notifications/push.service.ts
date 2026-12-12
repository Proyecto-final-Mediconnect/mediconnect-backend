import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

/** Por defecto; `EXPO_PUSH_URL` lo pisa para apuntar a un mock. */
const DEFAULT_EXPO_PUSH_URL = 'https://exp.host';

/** Tope por request: mandar el push no puede demorar la respuesta del chat. */
const REQUEST_TIMEOUT_MS = 5_000;

/** Expo acepta hasta 100 mensajes por request. */
const MAX_MESSAGES_PER_REQUEST = 100;

/** Expo acepta hasta 1000 ids por consulta de receipts. */
const MAX_RECEIPTS_PER_REQUEST = 1000;

/**
 * Cuánto esperar antes de consultar un receipt. Expo los tiene listos en
 * segundos o pocos minutos; antes de eso no vuelve nada para ese id.
 */
const RECEIPT_DELAY_MS = 15 * 60_000;

/** Expo guarda los receipts 24 h: un ticket más viejo ya no tiene a quién preguntarle. */
const RECEIPT_TTL_MS = 24 * 60 * 60_000;

/** Para la consulta de receipts: corre en un job, no en la respuesta del chat. */
const RECEIPTS_TIMEOUT_MS = 30_000;

/** El canal de Android donde caen los avisos de mensajes (lo crea la app). */
export const MESSAGES_CHANNEL_ID = 'mensajes';

/** `ExponentPushToken[...]` o `ExpoPushToken[...]`: lo que da `getExpoPushTokenAsync`. */
export const EXPO_PUSH_TOKEN_PATTERN =
  /^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/;

export interface PushMessage {
  title: string;
  body: string;
  /** Lo que la app lee al tocar la notificación. No se muestra. */
  data: Record<string, string>;
  /** Canal de Android. Por defecto, el de mensajes (`MESSAGES_CHANNEL_ID`). */
  channelId?: string;
}

interface ExpoTicket {
  status: 'ok' | 'error';
  /** Solo en los `ok`: con esto se consulta el receipt. */
  id?: string;
  message?: string;
  details?: { error?: string };
}

/** Lo que devuelve Expo por cada id en `getReceipts`. */
interface ExpoReceipt {
  status: 'ok' | 'error';
  message?: string;
  details?: { error?: string };
}

/** Resultado de una corrida de `check-push-receipts` (ENG-249). */
export interface ReceiptCheckSummary {
  /** Tickets por los que se preguntó a Expo. */
  checked: number;
  /** Tickets con receipt: se dejan de seguir. */
  resolved: number;
  /** Tokens borrados por `DeviceNotRegistered`. */
  unregistered: number;
  /** Receipts con otro error (solo se loguean). */
  errors: number;
  /** Tickets de más de 24 h que se dejan de seguir sin respuesta. */
  expired: number;
}

/**
 * Notificaciones push a la app mobile por Expo Push (ENG-71).
 *
 * Va por la API HTTP con `fetch`, como los emails de ENG-68: es un solo
 * endpoint y así no se suma el SDK. Expo entrega por FCM en Android con las
 * credenciales cargadas en EAS; el backend no las ve.
 *
 * El push es un aviso extra, no la fuente de verdad: el mensaje ya quedó
 * guardado y con su aviso in-app. Por eso **`sendToUser` nunca tira** y no
 * reintenta:
 * - un error **permanente** (`DeviceNotRegistered`: la app se desinstaló o el
 *   token venció) borra el token, para no volver a mandarle;
 * - uno **transitorio** (Expo caído, timeout, 429) solo se loguea: el próximo
 *   mensaje vuelve a intentar.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Guarda el token del dispositivo para el usuario. Si el token ya era de otra
   * persona (un celular compartido en el que cambió la sesión), pasa al nuevo
   * usuario: el anterior no tiene que seguir recibiendo sus avisos ahí.
   *
   * `updated_at` marca el último registro: un receipt `DeviceNotRegistered` de
   * un push anterior no borra un token que se volvió a registrar después
   * (ENG-249).
   */
  async register(
    userId: string,
    token: string,
    platform: string | undefined,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.pushToken.upsert({
      where: { token },
      create: {
        user_id: userId,
        token,
        platform: platform ?? null,
        updated_at: now,
      },
      update: { user_id: userId, platform: platform ?? null, updated_at: now },
    });
  }

  /** Borra el token del usuario al cerrar sesión. Uno ajeno no se toca. */
  async unregister(userId: string, token: string): Promise<void> {
    await this.prisma.pushToken.deleteMany({
      where: { token, user_id: userId },
    });
  }

  /** Manda el push a todos los dispositivos del usuario. **Nunca tira.** */
  async sendToUser(userId: string, message: PushMessage): Promise<void> {
    try {
      const tokens = (
        await this.prisma.pushToken.findMany({
          where: { user_id: userId },
          select: { token: true },
          take: MAX_MESSAGES_PER_REQUEST,
        })
      ).map((t) => t.token);
      if (tokens.length === 0) return;

      // ENG-249: cuándo salió el push, para no borrar con su receipt un token
      // que se registre de nuevo después. Mismo reloj que `register`.
      const sentAt = new Date();
      const tickets = await this.post(
        tokens.map((to) => ({
          to,
          title: message.title,
          body: message.body,
          data: message.data,
          sound: 'default',
          priority: 'high',
          channelId: message.channelId ?? MESSAGES_CHANNEL_ID,
        })),
      );
      if (!tickets) return;

      // Los tickets vuelven en el mismo orden que los mensajes.
      const unregistered = tokens.filter(
        (_, i) =>
          tickets[i]?.status === 'error' &&
          tickets[i]?.details?.error === 'DeviceNotRegistered',
      );
      if (unregistered.length > 0) {
        await this.prisma.pushToken.deleteMany({
          where: { token: { in: unregistered } },
        });
      }
      const otherErrors = tickets.filter(
        (t) =>
          t.status === 'error' && t.details?.error !== 'DeviceNotRegistered',
      );
      if (otherErrors.length > 0) {
        // El mensaje de Expo no trae el texto del push, así que se puede loguear.
        this.logger.warn(
          `Expo rechazó ${otherErrors.length} push(es): ${otherErrors
            .map((t) => t.details?.error ?? t.message ?? 'sin detalle')
            .join(', ')}`,
        );
      }
      // ENG-249: un `ok` no garantiza la entrega; `DeviceNotRegistered` puede
      // llegar recién en el receipt. Se guarda el id para que lo consulte el job
      // `check-push-receipts`.
      const pending = tokens.flatMap((token, i) => {
        const ticket = tickets[i];
        return ticket?.status === 'ok' && ticket.id
          ? [{ ticket_id: ticket.id, token, created_at: sentAt }]
          : [];
      });
      if (pending.length > 0) {
        // Aparte: si falla, el push ya salió y los tokens muertos ya se borraron.
        await this.prisma.pushReceiptPending
          .createMany({ data: pending, skipDuplicates: true })
          .catch((err: unknown) =>
            this.logger.warn(
              `No se pudieron guardar los tickets de Expo: ${String(err)}`,
            ),
          );
      }
    } catch (err) {
      this.logger.error(`No se pudo mandar el push: ${String(err)}`);
    }
  }

  /**
   * Consulta los receipts de los tickets pendientes (ENG-249) y borra los
   * tokens de los celulares que Expo da de baja (`DeviceNotRegistered`).
   *
   * - Pregunta por los tickets de más de 15 minutos, los más viejos primero,
   *   hasta 1000 por corrida (el límite de Expo). Con el volumen de la app
   *   alcanza de sobra; lo que no entra va en la próxima corrida.
   * - Un ticket con receipt se deja de seguir. Uno sin receipt todavía sigue
   *   hasta las 24 h, cuando Expo ya no lo guarda.
   * - Los otros errores se loguean con su código, nunca con el texto del push.
   *
   * Idempotente. Si Expo no responde, **tira**: el job queda `ERROR` en la
   * bitácora y los pendientes se consultan en la próxima corrida.
   */
  async checkReceipts(now: Date = new Date()): Promise<ReceiptCheckSummary> {
    const { count: expired } = await this.prisma.pushReceiptPending.deleteMany({
      where: { created_at: { lt: new Date(now.getTime() - RECEIPT_TTL_MS) } },
    });

    const due = await this.prisma.pushReceiptPending.findMany({
      where: {
        created_at: { lte: new Date(now.getTime() - RECEIPT_DELAY_MS) },
      },
      select: { ticket_id: true, token: true, created_at: true },
      orderBy: { created_at: 'asc' },
      take: MAX_RECEIPTS_PER_REQUEST,
    });
    const summary: ReceiptCheckSummary = {
      checked: due.length,
      resolved: 0,
      unregistered: 0,
      errors: 0,
      expired,
    };
    if (due.length === 0) return summary;

    const receipts = await this.getReceipts(due.map((d) => d.ticket_id));

    const resolved: string[] = [];
    // Por token, el envío más reciente que Expo dio por `DeviceNotRegistered`.
    const unregistered = new Map<string, Date>();
    const otherErrors: string[] = [];
    for (const { ticket_id, token, created_at } of due) {
      const receipt = receipts[ticket_id];
      if (!receipt) continue;
      resolved.push(ticket_id);
      if (receipt.status !== 'error') continue;
      if (receipt.details?.error === 'DeviceNotRegistered') {
        const previous = unregistered.get(token);
        if (!previous || created_at > previous) {
          unregistered.set(token, created_at);
        }
      } else {
        otherErrors.push(receipt.details?.error ?? 'sin detalle');
      }
    }

    if (unregistered.size > 0) {
      // Solo si el token no se volvió a registrar después de ese envío: si la
      // app lo registró de nuevo entre el push y el receipt, sigue vigente.
      const { count } = await this.prisma.pushToken.deleteMany({
        where: {
          OR: [...unregistered].map(([token, sentAt]) => ({
            token,
            updated_at: { lte: sentAt },
          })),
        },
      });
      summary.unregistered = count;
    }
    if (resolved.length > 0) {
      await this.prisma.pushReceiptPending.deleteMany({
        where: { ticket_id: { in: resolved } },
      });
    }
    if (otherErrors.length > 0) {
      // Solo el código de error: ni el token ni el texto del push.
      this.logger.warn(
        `Expo informó ${otherErrors.length} receipt(s) con error: ${otherErrors.join(', ')}`,
      );
    }
    summary.resolved = resolved.length;
    summary.errors = otherErrors.length;
    return summary;
  }

  /** Los receipts que Expo ya tiene, por id de ticket. **Tira** si Expo falla. */
  private async getReceipts(
    ids: string[],
  ): Promise<Record<string, ExpoReceipt>> {
    const response = await fetch(
      `${this.baseUrl()}/--/api/v2/push/getReceipts`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ids }),
        signal: AbortSignal.timeout(RECEIPTS_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `Expo Push respondió ${response.status} a getReceipts: ${detail.slice(0, 300)}`,
      );
    }
    const body = (await response.json().catch(() => ({}))) as {
      data?: Record<string, ExpoReceipt>;
    };
    return body.data && typeof body.data === 'object' ? body.data : {};
  }

  private baseUrl(): string {
    return this.config.get<string>('EXPO_PUSH_URL') ?? DEFAULT_EXPO_PUSH_URL;
  }

  private headers(): Record<string, string> {
    const accessToken = this.config.get<string>('EXPO_ACCESS_TOKEN');
    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      // Solo si el proyecto de Expo exige "Enhanced Security for Push".
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    };
  }

  /** `null` si el envío falló entero (transitorio): ya quedó logueado. */
  private async post(messages: object[]): Promise<ExpoTicket[] | null> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}/--/api/v2/push/send`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(messages),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      this.logger.warn(`No se pudo contactar a Expo Push: ${String(cause)}`);
      return null;
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      this.logger.warn(
        `Expo Push respondió ${response.status}: ${detail.slice(0, 300)}`,
      );
      return null;
    }

    const body = (await response.json().catch(() => ({}))) as {
      data?: ExpoTicket[];
    };
    return Array.isArray(body.data) ? body.data : null;
  }
}
