import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MERCADOPAGO_API_URL, REQUEST_TIMEOUT_MS } from './mercadopago.config';

/**
 * Cliente de la API REST de MercadoPago (ENG-61, ADR-013).
 *
 * Wrapper fino sobre `fetch`, por la misma razón que `DailyService`: el SDK
 * oficial (`mercadopago`) arrastra su propia capa de configuración y de tipos
 * para envolver tres endpoints que son HTTP plano, y Node 22+ ya trae `fetch`.
 * Una dependencia menos en un módulo que toca plata es una superficie menos que
 * auditar.
 *
 * ## Sandbox y producción comparten host
 *
 * No hay un dominio de pruebas: `api.mercadopago.com` es el mismo para los dos
 * entornos y lo único que los separa es el access token (`TEST-...` contra
 * `APP_USR-...`). Es la trampa principal de la integración y está anotada en el
 * informe del spike: con el token equivocado en el `.env` se cobra de verdad.
 * `MERCADOPAGO_API_URL` existe solo para apuntar a un mock en pruebas manuales,
 * igual que `DAILY_API_URL`.
 */

/** Ítem de una preferencia. MercadoPago exige título, cantidad y precio. */
export interface PreferenceItem {
  title: string;
  quantity: number;
  unitPrice: number;
  currencyId: string;
}

/** Preferencia creada: es el "carrito" al que se manda al pagador. */
export interface Preference {
  id: string;
  /** URL del Checkout Pro de producción. */
  initPoint: string;
  /** URL del Checkout Pro con las credenciales de prueba. */
  sandboxInitPoint: string;
  /** Lo que se mandó como `external_reference`: es el hilo que ata el pago con
   *  el turno cuando vuelve el webhook. */
  externalReference: string;
  /** Hasta cuándo se puede pagar. `null` si la preferencia no vence, que con
   *  las que crea este service no debería pasar nunca. */
  expiresAt: Date | null;
  /** Adónde vuelve el navegador al aprobarse el pago. Sirve para saber si una
   *  preferencia que se va a reutilizar vuelve a la web o a la app (ENG-172). */
  backUrlSuccess: string | null;
  /** ENG-210: la parte de la plataforma en un pago con split. `null` sin split. */
  marketplaceFee: number | null;
}

/**
 * Pago tal como lo reporta MercadoPago.
 *
 * Es la **fuente de verdad** del estado, y por eso ENG-64 lo vuelve a pedir en
 * vez de leer el body del webhook: la firma de MercadoPago cubre el manifest
 * (id + request-id + ts), no el cuerpo del request. Ver
 * `mercadopago-signature.ts`.
 */
export interface MercadoPagoPayment {
  id: string;
  /** `approved`, `pending`, `rejected`, `cancelled`, `refunded`, ... */
  status: string;
  /** Detalle del estado: distingue "fondos insuficientes" de "tarjeta robada". */
  statusDetail: string;
  transactionAmount: number;
  currencyId: string;
  /** El id del turno que puso quien creó la preferencia. `null` si la
   *  preferencia se creó sin él, que es un error de programación del lado
   *  nuestro y ENG-64 lo trata como tal. */
  externalReference: string | null;
  /** Medio de pago concreto (`visa`, `master`, `account_money`, ...). */
  paymentMethodId: string | null;
  /** Momento de la aprobación, ISO-8601. `null` mientras no esté aprobado. */
  approvedAt: string | null;
  /**
   * Costo del medio de pago (`fee_details` de tipo `mercadopago_fee`), para el
   * desglose de ENG-210. `null` si MercadoPago no lo informó.
   */
  mercadopagoFee: number | null;
  /** Cuándo se libera el dinero, ISO-8601. `null` si no lo informó. */
  moneyReleaseDate: string | null;
  /** `user_id` de la cuenta que cobró. */
  collectorId: string | null;
  /**
   * ENG-254: lo que se quedó la plataforma en un pago con split
   * (`fee_details` de tipo `application_fee`). `null` sin split.
   */
  marketplaceFee: number | null;
  /**
   * ENG-290: cuánto se devolvió del pago (total o parcial). 0 si nada. Un
   * reembolso parcial deja el pago `approved`, así que el estado solo no
   * alcanza para saber si hubo devolución.
   */
  transactionAmountRefunded: number;
}

/** Reembolso tal como lo reporta MercadoPago (ENG-65). */
export interface MercadoPagoRefund {
  id: string;
  /** `approved`, `in_process`, `rejected`, `cancelled`, ... */
  status: string;
  amount: number;
}

/** Respuesta de `POST /v1/payments/:id/refunds`. Solo se tipa lo que se usa. */
interface RefundResponse {
  id: number | string;
  status: string;
  amount: number;
}

/** Respuesta de `POST`/`GET /checkout/preferences`. Solo se tipa lo que se usa. */
interface PreferenceResponse {
  id: string;
  init_point: string;
  sandbox_init_point: string;
  external_reference?: string;
  expires?: boolean;
  expiration_date_to?: string | null;
  back_urls?: { success?: string };
  marketplace_fee?: number | null;
}

/**
 * Tipos de medio de pago que no se ofrecen: `ticket` (Rapipago, Pago Fácil) y
 * `atm` (cajero, Red Link). Los dos quedan `pending` y se acreditan días
 * después, cuando el turno ya pasó o el horario ya lo tomó otra persona: se
 * cobraría algo que no se puede confirmar. Un turno se paga en el momento o no
 * se paga.
 */
const EXCLUDED_PAYMENT_TYPES = ['ticket', 'atm'];

/**
 * Lo que el paciente ve en el resumen de su tarjeta. Sin esto aparece lo que
 * MercadoPago ponga por defecto, y un cargo que no se reconoce termina en un
 * desconocimiento ante el banco (contracargo). Máximo 22 caracteres.
 */
const STATEMENT_DESCRIPTOR = 'MEDICONNECT';

/**
 * Un solo pago, sin cuotas. Con el split cobra la cuenta del profesional: si
 * tiene activadas las "cuotas sin interés", MercadoPago le descuenta el costo
 * de financiación y el neto deja de coincidir con el desglose (precio −
 * comisión − cargo de MercadoPago) que muestran "Mis cobros" y la conciliación.
 */
const MAX_INSTALLMENTS = 1;

/**
 * Fecha en el formato que pide MercadoPago para `expiration_date_to`
 * (`yyyy-MM-dd'T'HH:mm:ss.SSSZ`, p. ej. `2026-10-14T12:00:00.000-03:00`).
 *
 * Se manda con el offset de Argentina explícito en vez del `Z` de
 * `toISOString()`: es lo que muestran todos los ejemplos de la documentación, y
 * Argentina no tiene horario de verano, así que `-03:00` es fijo.
 */
export function toMercadoPagoDate(date: Date): string {
  const local = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return local.toISOString().replace('Z', '-03:00');
}

/**
 * Suma de los cargos de MercadoPago del pago. `fee_details` también trae la
 * comisión de la plataforma (`application_fee`) cuando hay split: esa no cuenta
 * acá, se calcula con el porcentaje congelado.
 */
export function mercadopagoFeeOf(
  feeDetails: { type: string; amount: number }[] | null | undefined,
): number | null {
  return feeSumOf(feeDetails, 'mercadopago_fee');
}

/** Suma de los cargos de un tipo de `fee_details`; `null` si no hay ninguno. */
function feeSumOf(
  feeDetails: { type: string; amount: number }[] | null | undefined,
  type: 'mercadopago_fee' | 'application_fee',
): number | null {
  if (!feeDetails) return null;
  const fees = feeDetails.filter((f) => f.type === type);
  if (fees.length === 0) return null;
  return Math.round(fees.reduce((sum, f) => sum + f.amount, 0) * 100) / 100;
}

/** Respuesta de `GET /v1/payments/:id`. Solo se tipa lo que se usa. */
interface PaymentResponse {
  id: number | string;
  status: string;
  status_detail?: string;
  transaction_amount: number;
  currency_id: string;
  external_reference?: string | null;
  payment_method_id?: string | null;
  date_approved?: string | null;
  fee_details?: { type: string; amount: number }[] | null;
  money_release_date?: string | null;
  collector_id?: number | string | null;
  transaction_amount_refunded?: number | null;
}

@Injectable()
export class MercadoPagoService {
  private readonly logger = new Logger(MercadoPagoService.name);

  constructor(private readonly config: ConfigService) {}

  /**
   * `MERCADOPAGO_ACCESS_TOKEN` es opcional en la validación de entorno —el
   * backend tiene que bootear en CI y en local sin credenciales de terceros—,
   * así que la ausencia se detecta acá y sale como un 503 explicado en vez de un
   * 401 de MercadoPago. Mismo criterio que `DailyService.isConfigured`.
   */
  isConfigured(): boolean {
    return Boolean(this.config.get<string>('MERCADOPAGO_ACCESS_TOKEN'));
  }

  /**
   * `true` si se está operando contra el entorno de prueba.
   *
   * Lo usa ENG-63 para dos cosas distintas: a qué `init_point` mandar al pagador y si
   * avisarle en pantalla que el cobro no es real.
   *
   * **Se puede forzar con `MERCADOPAGO_SANDBOX` y por eso existe esa variable.**
   * Inferirlo del prefijo del token alcanza mientras las credenciales de prueba
   * sean `TEST-`, pero las de un *usuario de prueba* creado con el endpoint de
   * test users son `APP_USR-` igual que las productivas: ahí el prefijo deja de
   * distinguir nada y el flag miente, sin que nadie se entere hasta que alguien
   * mira un checkout que no debería poder completarse.
   *
   * No se cambió la regla del prefijo —que `APP_USR-` pase a significar sandbox
   * rompería las credenciales productivas de verdad, y cuál de los dos
   * `init_point` corresponde a un usuario de prueba no está documentado— sino
   * que se agregó la forma de decirlo explícitamente. Una variable en Render
   * resuelve el caso sin tocar código ni apostar a una inferencia.
   */
  isSandbox(): boolean {
    const explicito = this.config.get<string>('MERCADOPAGO_SANDBOX');
    if (explicito !== undefined && explicito !== '') {
      return explicito === 'true';
    }

    return (
      this.config
        .get<string>('MERCADOPAGO_ACCESS_TOKEN')
        ?.startsWith('TEST-') ?? false
    );
  }

  /**
   * Crea una preferencia de Checkout Pro y devuelve las URLs para pagarla.
   *
   * `externalReference` es el dato que hace que todo esto funcione: MercadoPago
   * lo devuelve intacto en el pago, y es lo único que ata la notificación con el
   * turno. Sin él, cuando llega el webhook con un `payment_id` no hay forma de
   * saber qué turno confirmar.
   *
   * `notificationUrl` es adónde MercadoPago va a mandar el webhook de ENG-64.
   * Tiene que ser pública y HTTPS: en local no alcanza con `localhost`, hace
   * falta un túnel (ver el informe del spike).
   *
   * La preferencia **siempre vence** (`expiresAt`) y es **binaria**: el pago se
   * aprueba o se rechaza en el momento, sin quedar pendiente. Sin las dos cosas,
   * un link viejo —o un pago en efectivo que se acredita días después— cobra un
   * turno que ya no se puede confirmar, y no hay reembolso automático.
   */
  async createPreference(params: {
    externalReference: string;
    notificationUrl: string;
    item: PreferenceItem;
    /** URLs de vuelta al front después de pagar. */
    backUrls: { success: string; failure: string; pending: string };
    /** Desde cuándo MercadoPago deja de aceptar pagos de esta preferencia. */
    expiresAt: Date;
    /** Clave de idempotencia. Red de seguridad para dos requests simultáneos:
     *  la defensa principal contra preferencias duplicadas es reutilizar la
     *  guardada (ver `AppointmentPaymentService`). */
    idempotencyKey?: string;
    /** ENG-210 (split, ADR-019): el token del profesional que cobra. */
    accessToken?: string;
    /** ENG-210 (split): lo que se queda la plataforma (comisión + deuda). */
    marketplaceFee?: number;
  }): Promise<Preference> {
    this.assertConfigured();

    const body = await this.request<PreferenceResponse>(
      'POST',
      '/checkout/preferences',
      {
        external_reference: params.externalReference,
        notification_url: params.notificationUrl,
        items: [
          {
            title: params.item.title,
            quantity: params.item.quantity,
            unit_price: params.item.unitPrice,
            currency_id: params.item.currencyId,
          },
        ],
        back_urls: params.backUrls,
        // Vuelve solo al front cuando el pago se aprueba. No se usa como señal
        // de confirmación: el back_url lo dispara el navegador del pagador y es
        // trivial de falsificar. Quien confirma es el webhook (ENG-64).
        // MercadoPago rechaza `auto_return` con un back_url `http://` (la web
        // en localhost): ahí se omite y el pagador vuelve con "Volver al sitio".
        ...(params.backUrls.success.startsWith('http://')
          ? {}
          : { auto_return: 'approved' }),
        expires: true,
        expiration_date_to: toMercadoPagoDate(params.expiresAt),
        // Sin estados intermedios: lo que no se aprueba en el momento se
        // rechaza, y el turno no queda esperando una acreditación que puede
        // llegar cuando ya no sirve.
        binary_mode: true,
        statement_descriptor: STATEMENT_DESCRIPTOR,
        payment_methods: {
          excluded_payment_types: EXCLUDED_PAYMENT_TYPES.map((id) => ({ id })),
          installments: MAX_INSTALLMENTS,
        },
        ...(params.marketplaceFee !== undefined && {
          marketplace_fee: params.marketplaceFee,
        }),
      },
      params.idempotencyKey,
      params.accessToken,
    );

    return this.toPreference(body, params.externalReference);
  }

  /**
   * Preferencia ya creada, para poder reutilizarla en vez de crear otra.
   *
   * Una preferencia nueva por cada click deja vivas las anteriores, y cualquiera
   * de ellas se puede pagar desde una pestaña que quedó abierta.
   */
  async getPreference(
    preferenceId: string,
    accessToken?: string,
  ): Promise<Preference> {
    this.assertConfigured();

    const body = await this.request<PreferenceResponse>(
      'GET',
      `/checkout/preferences/${encodeURIComponent(preferenceId)}`,
      undefined,
      undefined,
      accessToken,
    );

    return this.toPreference(body, body.external_reference ?? '');
  }

  /**
   * Cambia adónde vuelve el navegador después de pagar (ENG-172).
   *
   * Se usa cuando un turno que ya tiene preferencia se paga desde la otra punta
   * —empezó en la web y sigue en la app, o al revés—. Crear otra dejaría viva la
   * anterior y el turno tendría dos links pagables; actualizar la misma no.
   * MercadoPago conserva el `auto_return` y el vencimiento.
   */
  async updateBackUrls(
    preferenceId: string,
    backUrls: { success: string; failure: string; pending: string },
    accessToken?: string,
  ): Promise<void> {
    this.assertConfigured();

    await this.request(
      'PUT',
      `/checkout/preferences/${encodeURIComponent(preferenceId)}`,
      { back_urls: backUrls },
      undefined,
      accessToken,
    );
  }

  /**
   * Vence una preferencia ya: después de esto MercadoPago no acepta pagos con
   * ella. Se usa al cancelar el turno, para que el link que el paciente dejó
   * abierto no cobre un turno que ya no existe.
   */
  async expirePreference(
    preferenceId: string,
    now: Date,
    accessToken?: string,
  ): Promise<void> {
    this.assertConfigured();

    await this.request(
      'PUT',
      `/checkout/preferences/${encodeURIComponent(preferenceId)}`,
      { expires: true, expiration_date_to: toMercadoPagoDate(now) },
      undefined,
      accessToken,
    );
  }

  private toPreference(
    body: PreferenceResponse,
    externalReference: string,
  ): Preference {
    return {
      id: body.id,
      initPoint: body.init_point,
      sandboxInitPoint: body.sandbox_init_point,
      externalReference: body.external_reference ?? externalReference,
      expiresAt:
        body.expires && body.expiration_date_to
          ? new Date(body.expiration_date_to)
          : null,
      backUrlSuccess: body.back_urls?.success || null,
      marketplaceFee: body.marketplace_fee || null,
    };
  }

  /**
   * Estado real de un pago, pedido a MercadoPago.
   *
   * Es el corazón de ENG-64. El webhook trae un `data.id` firmado y **nada más
   * que sea confiable**: el body no entra en la firma. Así que el flujo es
   * siempre verificar la firma, quedarse con el id, y volver a preguntar acá.
   */
  async getPayment(
    paymentId: string,
    accessToken?: string,
  ): Promise<MercadoPagoPayment> {
    this.assertConfigured();

    const body = await this.request<PaymentResponse>(
      'GET',
      `/v1/payments/${encodeURIComponent(paymentId)}`,
      undefined,
      undefined,
      accessToken,
    );

    return toPayment(body);
  }

  /**
   * Pagos de una preferencia, buscados por `external_reference` (el id del
   * turno), del más nuevo al más viejo.
   *
   * Es el respaldo del webhook: si la notificación no llega o no pasa la firma,
   * la pantalla de espera igual se entera de un pago aprobado preguntándole
   * acá. Lo que devuelve sale de la API con nuestro token, igual que
   * `getPayment`, así que vale como fuente de verdad.
   */
  async searchPayments(
    externalReference: string,
    accessToken?: string,
  ): Promise<MercadoPagoPayment[]> {
    this.assertConfigured();

    const query = new URLSearchParams({
      external_reference: externalReference,
      sort: 'date_created',
      criteria: 'desc',
    });
    const body = await this.request<{ results?: PaymentResponse[] }>(
      'GET',
      `/v1/payments/search?${query.toString()}`,
      undefined,
      undefined,
      accessToken,
    );

    return (body.results ?? []).map(toPayment);
  }

  /**
   * Devuelve `amount` de un pago aprobado (ENG-65). Con un monto menor al
   * cobrado, MercadoPago hace un reembolso parcial; el pago sigue `approved`
   * hasta que se devuelve todo, y ahí pasa a `refunded`.
   *
   * La clave de idempotencia es obligatoria y no opcional como en las
   * preferencias: un reintento después de un timeout que sí llegó a
   * MercadoPago devolvería la plata dos veces.
   */
  async refundPayment(
    paymentId: string,
    amount: number,
    idempotencyKey: string,
    accessToken?: string,
  ): Promise<MercadoPagoRefund> {
    this.assertConfigured();

    const body = await this.request<RefundResponse>(
      'POST',
      `/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
      { amount },
      idempotencyKey,
      accessToken,
    );

    return { id: String(body.id), status: body.status, amount: body.amount };
  }

  /**
   * Un reembolso ya pedido (ENG-205): MercadoPago puede dejarlo `in_process` y
   * aprobarlo después. El job de reintentos consulta el estado en lugar de
   * volver a pedirlo.
   */
  async getRefund(
    paymentId: string,
    refundId: string,
    accessToken?: string,
  ): Promise<MercadoPagoRefund> {
    this.assertConfigured();
    const body = await this.request<RefundResponse>(
      'GET',
      `/v1/payments/${encodeURIComponent(paymentId)}/refunds/${encodeURIComponent(refundId)}`,
      undefined,
      undefined,
      accessToken,
    );
    return { id: String(body.id), status: body.status, amount: body.amount };
  }

  /**
   * Los reembolsos que MercadoPago tiene registrados para un pago (ENG-205).
   * Antes de reintentar uno que quedó sin respuesta, el job mira acá si
   * MercadoPago ya lo hizo: así un reintento nunca devuelve dos veces, aunque la
   * clave de idempotencia ya haya vencido.
   */
  async listRefunds(
    paymentId: string,
    accessToken?: string,
  ): Promise<MercadoPagoRefund[]> {
    this.assertConfigured();
    const body = await this.request<RefundResponse[]>(
      'GET',
      `/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
      undefined,
      undefined,
      accessToken,
    );
    return (body ?? []).map((r) => ({
      id: String(r.id),
      status: r.status,
      amount: r.amount,
    }));
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'La integración con MercadoPago no está configurada en este entorno (falta MERCADOPAGO_ACCESS_TOKEN).',
      );
    }
  }

  private async request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    /** ENG-210: el token del profesional en un pago con split (ADR-019). */
    tokenOverride?: string,
  ): Promise<T> {
    const accessToken =
      tokenOverride ??
      this.config.getOrThrow<string>('MERCADOPAGO_ACCESS_TOKEN');
    const baseUrl =
      this.config.get<string>('MERCADOPAGO_API_URL') ?? MERCADOPAGO_API_URL;

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
          ...(idempotencyKey !== undefined && {
            'X-Idempotency-Key': idempotencyKey,
          }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      // Timeout o fallo de red. El `cause` no se propaga al cliente: puede traer
      // la URL interna y al usuario no le dice nada.
      this.logger.error(
        `MercadoPago ${method} ${path} falló: ${String(cause)}`,
      );
      throw new MercadoPagoApiError(
        0,
        HttpStatus.SERVICE_UNAVAILABLE,
        'No pudimos comunicarnos con MercadoPago. Probá de nuevo en unos minutos.',
      );
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      // El detalle va al log y no a la respuesta: los errores de MercadoPago
      // citan el access token en algunos casos.
      this.logger.error(
        `MercadoPago ${method} ${path} devolvió ${response.status}: ${detail.slice(0, 300)}`,
      );
      throw new MercadoPagoApiError(
        response.status,
        // Siempre 502, nunca el status del proveedor tal cual: un 401 de
        // MercadoPago (token vencido) propagado como 401 haría que la web crea
        // que venció la sesión del usuario. El problema es del proveedor.
        HttpStatus.BAD_GATEWAY,
        `MercadoPago rechazó la operación (HTTP ${response.status}).`,
      );
    }

    const text = await response.text();
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      // Un 2xx con un cuerpo que no es JSON es un fallo del proveedor, y se
      // trata como tal: 502 explicado en vez de un 500 sin mensaje.
      this.logger.error(
        `MercadoPago ${method} ${path} devolvió un cuerpo que no es JSON: ${text.slice(0, 300)}`,
      );
      throw new MercadoPagoApiError(
        response.status,
        HttpStatus.BAD_GATEWAY,
        'MercadoPago devolvió una respuesta que no pudimos leer.',
      );
    }
  }
}

/**
 * Fallo hablando con MercadoPago.
 *
 * `HttpException` para que Nest la serialice sola, y guarda aparte el status del
 * proveedor para poder distinguir un 404 esperado (un `data.id` que no existe:
 * webhook falso o de otra cuenta) de un fallo real. `providerStatus` en 0
 * significa que no hubo respuesta: timeout o error de red.
 */
/** Un pago de la API de MercadoPago, con los nombres de este proyecto. */
function toPayment(body: PaymentResponse): MercadoPagoPayment {
  return {
    id: String(body.id),
    status: body.status,
    statusDetail: body.status_detail ?? '',
    transactionAmount: body.transaction_amount,
    currencyId: body.currency_id,
    externalReference: body.external_reference ?? null,
    paymentMethodId: body.payment_method_id ?? null,
    approvedAt: body.date_approved ?? null,
    mercadopagoFee: mercadopagoFeeOf(body.fee_details),
    moneyReleaseDate: body.money_release_date ?? null,
    collectorId: body.collector_id == null ? null : String(body.collector_id),
    marketplaceFee: feeSumOf(body.fee_details, 'application_fee'),
    transactionAmountRefunded: body.transaction_amount_refunded ?? 0,
  };
}

export class MercadoPagoApiError extends HttpException {
  constructor(
    readonly providerStatus: number,
    exposedStatus: HttpStatus,
    message: string,
  ) {
    super(message, exposedStatus);
    this.name = 'MercadoPagoApiError';
  }
}

/**
 * ENG-210: el token del profesional como argumento extra, solo si hay uno. Un
 * pago centralizado sigue llamando igual que antes, con el token de la plataforma.
 */
export function tokenArg(token: string | undefined | null): [] | [string] {
  return token ? [token] : [];
}
