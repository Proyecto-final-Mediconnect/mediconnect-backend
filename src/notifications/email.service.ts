import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Por defecto; `RESEND_API_URL` lo pisa para apuntar a un mock. */
const DEFAULT_RESEND_API_URL = 'https://api.resend.com';

/** Tope por request: el job manda de a uno y no puede quedar colgado. */
const REQUEST_TIMEOUT_MS = 10_000;

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /**
   * Resend no manda dos veces el mismo mensaje con la misma clave (ventana de
   * 24 h). Cubre el caso de que el envío salga pero se caiga la respuesta, y el
   * siguiente intento lo repita.
   */
  idempotencyKey: string;
  attachments?: {
    filename: string;
    /** En base64. */
    content: string;
    contentType: string;
  }[];
}

/**
 * Error de envío. `permanent` dice si reintentar tiene sentido: una dirección
 * inválida (400/422) va a fallar igual mañana, pero una caída de Resend, un 429
 * o una API key mal cargada (401/403) se arreglan solos o con un deploy.
 *
 * La excepción es el 403 `validation_error`: es el que da Resend cuando el
 * remitente no tiene dominio verificado (`onboarding@resend.dev`) y el
 * destinatario no es el dueño de la cuenta. Ese no se arregla reintentando, y
 * si se tomara como transitorio el job lo repetiría en cada corrida.
 */
export class EmailDeliveryError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'EmailDeliveryError';
  }
}

/**
 * Envío de emails transaccionales con Resend (ENG-68).
 *
 * Va por la API HTTP con `fetch` y no con el SDK: es un solo endpoint y así no
 * se suma una dependencia.
 *
 * Sin `RESEND_API_KEY` o sin `EMAIL_FROM` el servicio queda apagado: quien lo
 * usa pregunta `isConfigured()` y no manda. Es lo mismo que pasa con Sentry sin
 * DSN, y evita que un entorno de desarrollo mande mails reales.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(private readonly config: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(
      this.config.get<string>('RESEND_API_KEY') &&
      this.config.get<string>('EMAIL_FROM'),
    );
  }

  /** Manda el mensaje y devuelve el id de Resend. Tira `EmailDeliveryError`. */
  async send(message: EmailMessage): Promise<string> {
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    const from = this.config.get<string>('EMAIL_FROM');
    if (!apiKey || !from) {
      throw new EmailDeliveryError('Email no configurado.', false);
    }

    let response: Response;
    try {
      const baseUrl =
        this.config.get<string>('RESEND_API_URL') ?? DEFAULT_RESEND_API_URL;
      response = await fetch(`${baseUrl}/emails`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': message.idempotencyKey,
        },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(message.attachments && {
            attachments: message.attachments.map((a) => ({
              filename: a.filename,
              content: a.content,
              content_type: a.contentType,
            })),
          }),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new EmailDeliveryError(
        `No se pudo contactar a Resend: ${String(cause)}`,
        false,
      );
    }

    if (!response.ok) {
      // El cuerpo de error de Resend no trae el destinatario, así que se puede
      // loguear sin filtrar el email del paciente.
      const detail = await response.text().catch(() => '');
      throw new EmailDeliveryError(
        `Resend respondió ${response.status}: ${detail.slice(0, 300)}`,
        isPermanentFailure(response.status, detail),
      );
    }

    const body = (await response.json().catch(() => ({}))) as { id?: string };
    return body.id ?? '';
  }
}

function isPermanentFailure(status: number, detail: string): boolean {
  if (status === 400 || status === 422) return true;
  if (status !== 403) return false;
  try {
    const body = JSON.parse(detail) as { name?: unknown };
    return body.name === 'validation_error';
  } catch {
    return false;
  }
}
