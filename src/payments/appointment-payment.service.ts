import {
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '../../generated/prisma/client';
import { paymentBreakdown } from '../commission/commission';
import { CommissionService } from '../commission/commission.service';
import { ProfessionalDebtsService } from '../professional-debts/professional-debts.service';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import { holdExpiresAt } from '../appointments/unpaid-hold';
import { MercadoPagoAccountService } from './mercadopago-account.service';
import type { CheckoutOrigin } from './dto/create-checkout.dto';
import {
  MercadoPagoApiError,
  MercadoPagoService,
  Preference,
  tokenArg,
} from './mercadopago.service';
import { DEV_WEB_ORIGIN } from '../config/web-origin';

/**
 * Cobro del turno con MercadoPago Checkout Pro (ENG-63).
 *
 * Devuelve el link de pago de un turno reservado. Lo que pasa **después** del
 * pago no es de acá: confirmar el turno es ENG-64 (webhook), liberarlo si no se
 * paga es ENG-101 y devolver la plata al cancelar es ENG-65.
 *
 * ## Por qué esto no vive dentro de `book()`
 *
 * Reservar y pagar son dos operaciones con dueños distintos. Si crear la
 * preferencia fuera parte de la reserva, una caída de MercadoPago haría fallar
 * la reserva entera — y de las dos cosas, la que no se puede perder es el turno:
 * el horario queda tomado y el paciente puede reintentar el pago. Separarlas
 * también es lo que deja que ENG-101 libere el turno sin tener que deshacer nada
 * del lado del cobro.
 *
 * ## El contrato con ENG-64
 *
 * `external_reference` es **el id del turno**, y es lo único que ata la
 * notificación con la reserva: el webhook recibe un `payment_id` y busca el
 * `Payment` por `appointment_id` con ese valor. Si acá se mandara otra cosa, el
 * webhook loguearía "pago sin Payment asociado" y el turno no se confirmaría
 * nunca, con la plata ya cobrada. Es el punto de acople de toda la épica.
 *
 * ## Por qué la preferencia vence
 *
 * Un link de Checkout Pro sigue cobrable mientras no venza, aunque el turno ya
 * no se pueda confirmar: el paciente cancela y paga desde la pestaña que le
 * quedó abierta, o el turno pasa y el link sigue vivo. En esos casos el webhook
 * marca el pago `APROBADO` y contesta `turno-no-confirmable`: se cobra sin dar
 * nada a cambio, y hasta ENG-65 no hay reembolso automático. Por eso la
 * preferencia vence a los {@link PREFERENCE_TTL_MS}, al empezar el turno o al
 * vencer la retención de la reserva (ENG-101), lo que llegue antes. Tampoco
 * acepta efectivo ni pagos pendientes, y se vence a mano al cancelar o al
 * liberar el turno ({@link AppointmentPaymentService.expireCheckout}).
 *
 * Lo que esto **no** cubre: una misma preferencia acepta más de un pago (dos
 * pestañas, dos tarjetas). Si se aprueban dos, el webhook toma el segundo como
 * `ya-procesado` y esa plata hay que devolverla a mano. Detectarlo y
 * reembolsarlo queda para ENG-65.
 */

/** Lo que el front necesita para mandar al paciente a pagar. */
export interface CheckoutLink {
  appointmentId: string;
  /** URL del Checkout Pro a la que hay que redirigir. */
  checkoutUrl: string;
  /** `true` si se está operando contra credenciales de prueba. La web lo usa
   *  para mostrar un aviso y que nadie crea que cobró de verdad. */
  sandbox: boolean;
  amount: number;
  currency: string;
  status: string;
}

/** Fila de `appointments` que necesita este flujo. */
interface AppointmentRow {
  id: string;
  patient_id: string;
  professional_id: string;
  price: string | number;
  status: string;
  scheduled_at: string;
  created_at: string;
}

const APPOINTMENT_SELECT =
  'id, patient_id, professional_id, price, status, scheduled_at, created_at';

/**
 * Cuánto vive como máximo un link de pago, contado desde que se pide.
 *
 * Además nunca vive más que la retención de la reserva (`holdExpiresAt`,
 * ENG-101): un link pedido al minuto 14 de la reserva vence al 15, no al 29. Si
 * viviera más, el paciente podría pagar un turno que el job ya liberó.
 */
export const PREFERENCE_TTL_MS = 15 * 60 * 1000;

/**
 * Margen mínimo de vida que tiene que tener una preferencia guardada para
 * reutilizarla. Mandar al paciente a un checkout que vence mientras carga la
 * tarjeta es peor que crearle uno nuevo.
 */
const REUSE_MIN_REMAINING_MS = 2 * 60 * 1000;

/**
 * Estados del turno que admiten pago.
 *
 * Solo `RESERVADO_SIN_PAGAR`. `CONFIRMADO` ya está pago —volver a cobrarlo sería
 * cobrar dos veces— y el resto son turnos muertos.
 */
const PAYABLE_APPOINTMENT_STATUS = 'RESERVADO_SIN_PAGAR';

/**
 * Esquema de la app mobile (`scheme` en el `app.json` de mediconnect-mobile).
 * MercadoPago lo acepta en los `back_urls` con `auto_return`: al aprobarse el
 * pago el navegador abre la app y se cierra solo (ENG-172).
 */
const APP_SCHEME = 'mediconnect';

/** Estados del pago que ya cerraron el intento con plata adentro. */
const SETTLED_PAYMENT_STATUSES: ('APROBADO' | 'REEMBOLSADO')[] = [
  'APROBADO',
  'REEMBOLSADO',
];

/** Estados del pago con una preferencia que todavía se podría cobrar. */
const OPEN_PAYMENT_STATUSES: ('PENDIENTE' | 'RECHAZADO')[] = [
  'PENDIENTE',
  'RECHAZADO',
];

/** Código de Prisma para violación de unicidad. */
const PRISMA_UNIQUE_VIOLATION = 'P2002';

const PAYMENTS_UNAVAILABLE =
  'Los pagos no están disponibles en este momento. Probá de nuevo más tarde.';

@Injectable()
export class AppointmentPaymentService {
  private readonly logger = new Logger(AppointmentPaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
    private readonly mercadopago: MercadoPagoService,
    private readonly config: ConfigService,
    private readonly commission: CommissionService,
    private readonly debts: ProfessionalDebtsService,
    private readonly accounts: MercadoPagoAccountService,
  ) {}

  /**
   * Crea (o recupera) el link de pago del turno.
   *
   * Pedir el link dos veces —doble click, volver atrás en el navegador,
   * reintentar tras un error de red— devuelve **la misma preferencia** mientras
   * siga vigente: la guardada en `payments` se reutiliza en vez de crear otra.
   * Recién cuando venció se pide una nueva, y la clave de idempotencia cubre a
   * dos requests simultáneos que todavía no vieron la fila.
   *
   * Eso evita links duplicados, no cobros duplicados: una preferencia acepta
   * más de un pago (ver el comentario del archivo).
   */
  async createCheckout(
    accessToken: string,
    userId: string,
    appointmentId: string,
    now: Date = new Date(),
    origen: CheckoutOrigin = 'web',
  ): Promise<CheckoutLink> {
    if (!this.mercadopago.isConfigured()) {
      throw new ServiceUnavailableException(PAYMENTS_UNAVAILABLE);
    }

    const appointment = await this.readAppointment(accessToken, appointmentId);

    // Solo el paciente paga. El profesional ve el turno (la policy de SELECT
    // cubre los dos roles) pero no tiene nada que pagar.
    if (appointment.patient_id !== userId) {
      throw new ForbiddenException('Solo el paciente puede pagar este turno.');
    }

    if (appointment.status !== PAYABLE_APPOINTMENT_STATUS) {
      throw new ConflictException(
        appointment.status === 'CONFIRMADO'
          ? 'Ese turno ya está pago.'
          : 'Ese turno ya no está activo, así que no se puede pagar.',
      );
    }

    // ENG-101 no libera los turnos que ya empezaron, así que uno de ayer puede
    // seguir en RESERVADO_SIN_PAGAR y el webhook lo pasaría a CONFIRMADO.
    const scheduledAt = new Date(appointment.scheduled_at);
    if (scheduledAt <= now) {
      throw new ConflictException('Ese turno ya pasó: no se puede pagar.');
    }

    // La retención venció pero el job todavía no pasó (corre cada 5 minutos).
    // El turno ya no es del paciente: cobrarlo sería cobrar algo que en minutos
    // pasa a LIBERADO.
    const holdEndsAt = holdExpiresAt(new Date(appointment.created_at));
    if (holdEndsAt <= now) {
      throw new ConflictException(
        'La reserva venció porque no se pagó a tiempo. Volvé a reservar el turno.',
      );
    }

    // Antes de tocar MercadoPago: si falta configuración, mejor no cobrar.
    const notificationUrl = this.notificationUrl();
    const backUrls = this.backUrls(appointment.id, origen);

    // ENG-298: lo que no depende entre sí se pide en paralelo. Antes eran
    // cinco consultas en fila (precio, comisión, cuenta del profesional, pago
    // anterior, deuda) antes de llegar a MercadoPago, y el QR tardaba ~5 s.
    const splitRequired = this.accounts.isSplitEnabled();
    const [
      { amount, currency, professionalName },
      commissionPercent,
      split,
      existing,
    ] = await Promise.all([
      this.readChargeDetails(appointment),
      // ENG-210: la comisión que se cobra en este pago (ADR-019 §2). Se revisa
      // antes de crear la preferencia, que con el split la lleva como
      // `marketplace_fee`, por si el paciente ya pagó otro turno con el mismo
      // profesional desde que reservó.
      this.commission.resolveForCheckout(appointment),
      // ENG-210 (ADR-019 §1): con el split, la preferencia se crea con el token
      // del profesional y `marketplace_fee` = comisión + deuda que se recupera.
      // En la prueba piloto (flag apagado), sin cuenta se cobra centralizado.
      splitRequired || this.accounts.isSplitPilot(appointment.professional_id)
        ? this.accounts.getCharger(appointment.professional_id, now)
        : Promise.resolve(null),
      this.prisma.payment.findUnique({
        where: { appointment_id: appointment.id },
        select: {
          id: true,
          status: true,
          model: true,
          mercadopago_preference_id: true,
        },
      }),
    ]);
    // Sin una cuenta vinculada que sirva, no se cobra: el pago no tendría adónde ir.
    if (splitRequired && !split) {
      throw new ConflictException(
        'Este profesional todavía no puede recibir pagos. Probá más tarde.',
      );
    }
    // ADR-019 §5: lo que se le descuenta de este cobro por deudas abiertas, con
    // tope. Con el split se suma al `marketplace_fee`; se aplica al acreditar.
    const debtRecovery = await this.debts.planRecovery(
      appointment.professional_id,
      amount,
    );
    const marketplaceFee = split
      ? paymentBreakdown({ gross: amount, commissionPercent })
          .commission.plus(debtRecovery)
          .toDecimalPlaces(2)
          .toNumber()
      : undefined;

    if (
      existing &&
      (SETTLED_PAYMENT_STATUSES as string[]).includes(existing.status)
    ) {
      // Defensa en profundidad: el estado del turno ya debería haberlo frenado,
      // pero si quedaron desincronizados, la que manda es la fila del pago.
      throw new ConflictException('Ese turno ya tiene un pago registrado.');
    }

    // Una preferencia de otro modelo (se prendió el split entre dos intentos) o
    // con otra comisión no se reutiliza: cobraría con el reparto viejo.
    const sameModel =
      (existing?.model ?? 'CENTRALIZADO') ===
      (split ? 'SPLIT' : 'CENTRALIZADO');
    const reusable = sameModel
      ? await this.reusablePreference(
          existing?.mercadopago_preference_id ?? null,
          appointment.id,
          now,
          split?.accessToken,
          marketplaceFee ?? null,
        )
      : null;

    // Se empezó a pagar desde la otra punta: la misma preferencia, pero que
    // vuelva adonde está el paciente ahora. Si tiene el checkout abierto en las
    // dos puntas, el último en llamar decide adónde vuelve la preferencia (la
    // pestaña web podría terminar en `mediconnect://`); el estado igual sale
    // del webhook, no del retorno.
    if (reusable && reusable.backUrlSuccess !== backUrls.success) {
      await this.mercadopago.updateBackUrls(
        reusable.id,
        backUrls,
        ...tokenArg(split?.accessToken),
      );
    }

    // La preferencia anterior que no se reutiliza se vence antes de crear otra.
    // Si quedara viva, el paciente podría pagarla desde otra pestaña con el
    // reparto viejo, mientras la fila (modelo, comisión, deuda) ya es la de la
    // nueva: la plata iría a una cuenta y el reembolso se pediría a otra.
    if (!reusable && existing?.mercadopago_preference_id) {
      await this.expireReplaced(
        existing.mercadopago_preference_id,
        existing.model,
        split?.accessToken,
        now,
      );
    }

    const preference =
      reusable ??
      (await this.mercadopago.createPreference({
        // EL contrato con ENG-64. No tocar sin cambiar el webhook.
        externalReference: appointment.id,
        // Con el split, el webhook tiene que saber con qué token preguntar el
        // pago: el del profesional. Va en la URL; la firma igual se verifica.
        notificationUrl: split
          ? withProfessional(notificationUrl, appointment.professional_id)
          : notificationUrl,
        item: {
          title: `Consulta con ${professionalName}`,
          quantity: 1,
          unitPrice: amount,
          currencyId: currency,
        },
        backUrls,
        expiresAt: new Date(
          Math.min(
            now.getTime() + PREFERENCE_TTL_MS,
            scheduledAt.getTime(),
            holdEndsAt.getTime(),
          ),
        ),
        // Atada a la preferencia que se reemplaza: dos requests simultáneos ven
        // la misma fila y comparten clave, pero una vez vencida la anterior la
        // clave cambia y MercadoPago no devuelve la preferencia muerta.
        idempotencyKey: `${appointment.id}:${existing?.mercadopago_preference_id ?? 'inicial'}`,
        accessToken: split?.accessToken,
        marketplaceFee,
      }));

    const payment = await this.savePayment(
      appointment.id,
      amount,
      currency,
      preference.id,
      commissionPercent,
      debtRecovery,
      split?.mpUserId ?? null,
      marketplaceFee ?? null,
    );

    const sandbox = this.mercadopago.isSandbox();

    return {
      appointmentId: appointment.id,
      // En sandbox hay que usar el `sandbox_init_point`: el `init_point` de
      // producción con un token de prueba muestra un checkout que no se puede
      // completar.
      checkoutUrl: sandbox ? preference.sandboxInitPoint : preference.initPoint,
      sandbox,
      amount: Number(payment.amount),
      currency: payment.currency,
      status: payment.status,
    };
  }

  /**
   * Vence el link de pago del turno, si hay uno que todavía se pueda cobrar.
   *
   * Lo llaman la cancelación (ENG-55) y la liberación por falta de pago
   * (ENG-101): sin esto, la pestaña de MercadoPago que el paciente dejó abierta
   * sigue cobrando un turno que ya no existe.
   *
   * **Nunca tira.** Cancelar el turno es lo importante y ya pasó; si MercadoPago
   * no contesta, la preferencia igual vence sola a los {@link PREFERENCE_TTL_MS}
   * como mucho, y el error queda en el log.
   */
  async expireCheckout(appointmentId: string, now: Date = new Date()) {
    try {
      const payment = await this.prisma.payment.findUnique({
        where: { appointment_id: appointmentId },
        select: { id: true, status: true, mercadopago_preference_id: true },
      });

      if (
        !payment?.mercadopago_preference_id ||
        !(OPEN_PAYMENT_STATUSES as string[]).includes(payment.status) ||
        !this.mercadopago.isConfigured()
      ) {
        return;
      }

      await this.mercadopago.expirePreference(
        payment.mercadopago_preference_id,
        now,
        ...tokenArg(await this.accounts.tokenForPayment(payment.id)),
      );
    } catch (err) {
      this.logger.error(
        `No se pudo vencer la preferencia del turno ${appointmentId}: ${String(err)}`,
      );
    }
  }

  /**
   * Estado del pago de un turno, para que la pantalla de vuelta pueda decir algo
   * cierto.
   *
   * La vuelta del `back_url` **no confirma nada**: la dispara el navegador del
   * pagador y es trivial de falsificar. Quien mueve el estado es el webhook, y
   * esto solo lee lo que el webhook ya escribió. Puede devolver `PENDIENTE`
   * aunque el pago haya salido bien: MercadoPago redirige antes de notificar.
   */
  async readStatus(
    accessToken: string,
    userId: string,
    appointmentId: string,
  ): Promise<{
    appointmentId: string;
    status: string;
    appointmentStatus: string;
    /** Cuándo se acreditó, para la historia del turno; `null` si no se acreditó. */
    confirmedAt: string | null;
    /**
     * El comprobante, para la confirmación y el detalle (ENG-199): lo cobrado,
     * el medio que informó MercadoPago (`account_money`, `credit_card`…) y el
     * número de operación. `null` hasta que el pago se acredita.
     */
    receipt: {
      amount: number;
      currency: string;
      method: string | null;
      operationId: string | null;
    } | null;
  }> {
    const appointment = await this.readAppointment(accessToken, appointmentId);

    if (appointment.patient_id !== userId) {
      throw new ForbiddenException('Solo el paciente puede ver este pago.');
    }

    const payment = await this.prisma.payment.findUnique({
      where: { appointment_id: appointment.id },
      select: {
        status: true,
        confirmed_at: true,
        amount: true,
        currency: true,
        method: true,
        mercadopago_payment_id: true,
      },
    });

    return {
      appointmentId: appointment.id,
      // Sin fila todavía es "no empezó", no un error: el paciente puede abrir la
      // pantalla de pago sin haber generado el link.
      status: payment?.status ?? 'SIN_INICIAR',
      appointmentStatus: appointment.status,
      confirmedAt: payment?.confirmed_at?.toISOString() ?? null,
      // Un reembolsado también se cobró: el comprobante sigue siendo válido.
      receipt:
        payment &&
        (payment.status === 'APROBADO' || payment.status === 'REEMBOLSADO')
          ? {
              amount: Number(payment.amount),
              currency: payment.currency,
              method: payment.method,
              operationId: payment.mercadopago_payment_id,
            }
          : null,
    };
  }

  /**
   * La preferencia guardada, si todavía sirve: es del turno y le queda margen
   * de vida. `null` si hay que crear otra.
   *
   * Un 404 de MercadoPago (la preferencia es de otra cuenta, por ejemplo tras
   * rotar credenciales) también es "crear otra". Cualquier otro error se
   * propaga: si MercadoPago no contesta un GET, tampoco va a contestar el POST.
   */
  /**
   * Vence la preferencia que se reemplaza. Una de split solo se puede vencer
   * con el token del profesional: si ahora no lo hay, no se crea otra (habría
   * dos cobrables a la vez). Un 404 es que MercadoPago ya no la conoce.
   */
  private async expireReplaced(
    preferenceId: string,
    model: string | null,
    splitToken: string | undefined,
    now: Date,
  ): Promise<void> {
    const token = model === 'SPLIT' ? splitToken : undefined;
    if (model === 'SPLIT' && !token) {
      throw new ConflictException(
        'No pudimos preparar el pago de este turno. Probá de nuevo en unos minutos.',
      );
    }
    try {
      await this.mercadopago.expirePreference(
        preferenceId,
        now,
        ...tokenArg(token),
      );
    } catch (err) {
      if (err instanceof MercadoPagoApiError && err.providerStatus === 404) {
        return;
      }
      throw err;
    }
  }

  private async reusablePreference(
    preferenceId: string | null,
    appointmentId: string,
    now: Date,
    accessToken: string | undefined,
    marketplaceFee: number | null,
  ): Promise<Preference | null> {
    if (!preferenceId) {
      return null;
    }

    let preference: Preference;
    try {
      preference = await this.mercadopago.getPreference(
        preferenceId,
        ...tokenArg(accessToken),
      );
    } catch (err) {
      if (err instanceof MercadoPagoApiError && err.providerStatus === 404) {
        return null;
      }
      throw err;
    }

    const vigente =
      preference.expiresAt !== null &&
      preference.expiresAt.getTime() - now.getTime() >= REUSE_MIN_REMAINING_MS;

    return vigente &&
      preference.externalReference === appointmentId &&
      (preference.marketplaceFee ?? null) === marketplaceFee
      ? preference
      : null;
  }

  /**
   * Guarda (o actualiza) la fila del pago con la preferencia vigente.
   *
   * El monto se guarda ACÁ y no se vuelve a calcular: el webhook de ENG-64
   * compara lo que MercadoPago cobró contra esta fila. Si quedara en cero o
   * desactualizado, un pago legítimo se rechazaría —o peor, uno por menos plata
   * se aceptaría.
   *
   * Un reintento después de un pago rechazado vuelve la fila a `PENDIENTE`: hay
   * un intento nuevo en curso y la pantalla no tiene por qué seguir mostrando el
   * rechazo anterior. El `where` excluye los estados cerrados por si el webhook
   * aprobó el pago entre la lectura y esta escritura: ahí el upsert intenta
   * crear, choca con la unicidad de `appointment_id` y sale como 409 en vez de
   * pisar un `APROBADO`.
   */
  private async savePayment(
    appointmentId: string,
    amount: number,
    currency: string,
    preferenceId: string,
    commissionPercent: Prisma.Decimal,
    debtRecovery: Prisma.Decimal,
    /** ENG-210: `user_id` de MercadoPago del profesional si cobra con split. */
    splitCollectorId: string | null,
    /**
     * ENG-254: el `marketplace_fee` de la preferencia (la nueva o la que se
     * reutiliza, que tiene el mismo), para que la conciliación compare contra
     * lo que se le pidió a MercadoPago. `null` sin split.
     */
    marketplaceFee: number | null,
  ): Promise<{ status: string; amount: unknown; currency: string }> {
    const model = splitCollectorId ? 'SPLIT' : 'CENTRALIZADO';
    const { commission } = paymentBreakdown({
      gross: amount,
      commissionPercent,
    });
    try {
      return await this.prisma.payment.upsert({
        where: {
          appointment_id: appointmentId,
          status: { notIn: SETTLED_PAYMENT_STATUSES },
        },
        create: {
          appointment_id: appointmentId,
          amount,
          currency,
          status: 'PENDIENTE',
          mercadopago_preference_id: preferenceId,
          commission_percent: commissionPercent,
          commission_amount: commission,
          debt_recovered_amount: debtRecovery,
          marketplace_fee: marketplaceFee,
          model,
          collector_id: splitCollectorId,
        },
        update: {
          mercadopago_preference_id: preferenceId,
          status: 'PENDIENTE',
          commission_percent: commissionPercent,
          commission_amount: commission,
          debt_recovered_amount: debtRecovery,
          marketplace_fee: marketplaceFee,
          model,
          collector_id: splitCollectorId,
        },
        select: { status: true, amount: true, currency: true },
      });
    } catch (err) {
      if ((err as { code?: string }).code === PRISMA_UNIQUE_VIOLATION) {
        throw new ConflictException('Ese turno ya tiene un pago registrado.');
      }
      throw err;
    }
  }

  /**
   * Lee el turno con el JWT del usuario: la autorización es RLS
   * (`appointments_select_own`). Un turno ajeno simplemente no vuelve, y la
   * respuesta es 404 — un 403 confirmaría que ese id existe.
   */
  private async readAppointment(
    accessToken: string,
    appointmentId: string,
  ): Promise<AppointmentRow> {
    const client = this.supabase.getClientForToken(accessToken);

    const { data, error } = await client
      .from('appointments')
      .select(APPOINTMENT_SELECT)
      .eq('id', appointmentId)
      .maybeSingle();

    if (error) {
      throw new InternalServerErrorException(
        'No pudimos procesar el pago. Probá de nuevo en unos minutos.',
      );
    }
    if (!data) {
      throw new NotFoundException('Ese turno no existe.');
    }

    return data;
  }

  /**
   * Monto, moneda y nombre del profesional.
   *
   * El monto sale del turno y no del perfil del profesional: ENG-54 lo congela
   * en `appointments.price` al reservar, justamente para que un cambio de precio
   * posterior no altere lo que el paciente aceptó pagar.
   *
   * La moneda y el nombre sí salen del profesional —`appointments` no tiene
   * columna de moneda— y se leen por Prisma porque RLS no deja a un paciente
   * leer la fila de `professionals`.
   */
  private async readChargeDetails(appointment: AppointmentRow): Promise<{
    amount: number;
    currency: string;
    professionalName: string;
  }> {
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: appointment.professional_id },
      select: { first_name: true, last_name: true, currency: true },
    });

    const amount = Number(appointment.price);

    if (!Number.isFinite(amount) || amount <= 0) {
      // Un turno con precio cero o ilegible no se cobra: mandar eso a
      // MercadoPago da un error del proveedor que no dice nada útil.
      this.logger.error(
        `Turno ${appointment.id} con precio no cobrable: ${String(appointment.price)}`,
      );
      throw new ConflictException(
        'Ese turno no tiene un precio válido. Avisale al profesional.',
      );
    }

    return {
      amount,
      currency: professional?.currency ?? 'ARS',
      professionalName: professional
        ? `${professional.first_name} ${professional.last_name}`
        : 'profesional',
    };
  }

  /**
   * Adónde MercadoPago manda el webhook de ENG-64.
   *
   * Exige también `MERCADOPAGO_WEBHOOK_SECRET`: sin él el webhook descarta todas
   * las notificaciones (`sin-secreto-configurado`), que para el paciente es lo
   * mismo que si no llegaran.
   */
  private notificationUrl(): string {
    const url = this.config.get<string>('MERCADOPAGO_NOTIFICATION_URL');
    const secret = this.config.get<string>('MERCADOPAGO_WEBHOOK_SECRET');

    if (!url || !secret) {
      // Sin esto el pago se cobraría y el turno nunca se confirmaría, porque la
      // notificación no llegaría a ningún lado. Es preferible no cobrar.
      this.logger.error(
        'Cobro deshabilitado: falta MERCADOPAGO_NOTIFICATION_URL o MERCADOPAGO_WEBHOOK_SECRET.',
      );
      throw new ServiceUnavailableException(PAYMENTS_UNAVAILABLE);
    }

    return url;
  }

  /**
   * Adónde vuelve el navegador después de pagar.
   *
   * Las tres apuntan a la misma pantalla con un query param distinto: el
   * resultado real se lee del backend, así que la pantalla solo necesita saber
   * qué contarle al paciente mientras tanto.
   *
   * Sale de `WEB_ORIGIN`. En producción tiene que estar y ser **una** URL: el
   * fallback a `localhost` solo vale en desarrollo, y si `WEB_ORIGIN` pasara a
   * ser una lista de orígenes para CORS, el paciente que acaba de pagar volvería
   * a una URL rota. En los dos casos, 503 antes de cobrar.
   */
  private backUrls(
    appointmentId: string,
    origen: CheckoutOrigin,
  ): {
    success: string;
    failure: string;
    pending: string;
  } {
    // Desde la app vuelve a la app. El resultado lo sigue leyendo la pantalla
    // del backend: el query param solo dice qué contar mientras tanto.
    if (origen === 'app') {
      const app = `${APP_SCHEME}://pago/${appointmentId}`;
      return {
        success: `${app}?resultado=exito`,
        failure: `${app}?resultado=fallo`,
        pending: `${app}?resultado=pendiente`,
      };
    }

    const configured = this.config.get<string>('WEB_ORIGIN');
    const production = this.config.get<string>('NODE_ENV') === 'production';

    if (!configured && production) {
      this.logger.error('Cobro deshabilitado: falta WEB_ORIGIN en producción.');
      throw new ServiceUnavailableException(PAYMENTS_UNAVAILABLE);
    }

    let web: string;
    try {
      // Una lista separada por comas puede parsear como un host raro: se
      // rechaza antes de que `URL` la acepte.
      if (configured?.includes(',')) throw new Error('lista');
      web = new URL(configured ?? DEV_WEB_ORIGIN).origin;
    } catch {
      this.logger.error(
        `Cobro deshabilitado: WEB_ORIGIN no es una URL única (${configured}).`,
      );
      throw new ServiceUnavailableException(PAYMENTS_UNAVAILABLE);
    }
    const base = `${web}/turnos/${appointmentId}/pago`;

    return {
      success: `${base}?resultado=exito`,
      failure: `${base}?resultado=fallo`,
      pending: `${base}?resultado=pendiente`,
    };
  }
}

/** ENG-210: la URL del webhook con el profesional que cobra (`?pro=`). */
function withProfessional(
  notificationUrl: string,
  professionalId: string,
): string {
  const url = new URL(notificationUrl);
  url.searchParams.set('pro', professionalId);
  return url.toString();
}
