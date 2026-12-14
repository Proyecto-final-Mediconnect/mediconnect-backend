import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { Prisma, type Payment } from '../../generated/prisma/client';
import { paymentBreakdown } from '../commission/commission';
import { AppointmentNotificationsService } from '../notifications/appointment-notifications.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import {
  DEBT_AUDIT_ACTIONS,
  ProfessionalDebtsService,
} from '../professional-debts/professional-debts.service';
import { PrismaService } from '../prisma/prisma.service';
import { CancellationRefundService } from './cancellation-refund.service';
import { verifyWebhookSignature } from './mercadopago-signature';
import { MercadoPagoAccountService } from './mercadopago-account.service';
import {
  MercadoPagoApiError,
  MercadoPagoPayment,
  MercadoPagoService,
  tokenArg,
} from './mercadopago.service';
import {
  APPROVED_STATUS,
  SIGNATURE_TOLERANCE_SECONDS,
} from './mercadopago.config';

/** Lo que llega por HTTP, sin interpretar. El controller no decide nada. */
export interface IncomingWebhook {
  signatureHeader: string | undefined;
  requestId: string | undefined;
  dataId: string | undefined;
  /** `payment`, `merchant_order`, ... Llega como `type` o, en IPN, `topic`. */
  topic: string | undefined;
  payload: unknown;
  /**
   * ENG-210: `?pro=` de la URL de notificación de un pago con split. El pago es
   * del profesional, así que se le pregunta a MercadoPago con su token.
   */
  professionalId?: string;
}

/**
 * Qué se hizo con la notificación. Va al log y a la respuesta (que MercadoPago
 * ignora); el status HTTP es 200 en todos los casos menos cuando conviene que
 * MercadoPago reintente, y ahí el service tira.
 */
export type WebhookOutcome =
  | 'firma-invalida'
  | 'sin-secreto-configurado'
  | 'tipo-ignorado'
  | 'pago-desconocido'
  | 'monto-no-coincide'
  | 'ya-procesado'
  | 'pago-duplicado'
  | 'turno-confirmado'
  | 'turno-no-confirmable'
  | 'pago-rechazado'
  | 'pago-pendiente'
  | 'pago-reembolsado'
  | 'contracargo'
  | 'estado-no-manejado';

/** Estado de MercadoPago de un pago devuelto entero (ENG-65). */
const REFUNDED_STATUS = 'refunded';
const CHARGED_BACK_STATUS = 'charged_back';

/** `refunds.reason` del reembolso de un pago duplicado (ENG-144). */
const DUPLICATE_REFUND_PREFIX = 'PAGO_DUPLICADO:';

/** `refunds.last_error` de un reembolso que cerró un contracargo (ENG-260). */
export const CHARGEBACK_REFUND_NOTE =
  'Contracargo: el banco ya le devolvió el pago al paciente. No devolverlo a mano.';

/**
 * Cada cuánto se le pregunta a MercadoPago por el pago de un turno cuando el
 * webhook no lo confirmó. La pantalla de espera consulta cada 2 s: esto deja una
 * búsqueda cada 10 s por turno.
 */
export const RECONCILE_INTERVAL_MS = 10_000;
/** Cuántos turnos recuerda el freno de arriba antes de olvidar el más viejo. */
const RECONCILE_MEMORY = 1_000;

/** Estados de MercadoPago que significan "este intento no cobró". */
const REJECTED_STATUSES = ['rejected', 'cancelled'];
/** Todavía no hay resultado: llega otra notificación cuando lo haya. */
const PENDING_STATUSES = ['pending', 'in_process', 'authorized'];

/**
 * ENG-64 — confirma el turno cuando MercadoPago avisa que el pago se aprobó.
 *
 * El flujo sale de las conclusiones del spike (ENG-61):
 *
 * 1. **La firma no cubre el body.** MercadoPago firma `data.id + x-request-id +
 *    ts`. Una firma válida solo prueba que hubo una notificación sobre ese pago,
 *    así que el estado, el monto y el turno se leen de `GET /v1/payments/:id`,
 *    nunca del JSON que llegó.
 * 2. **El turno sale de `external_reference`**, que ENG-63 pone con el id del
 *    turno al crear la preferencia. Se busca el `Payment` por `appointment_id`.
 * 3. **Idempotente.** MercadoPago reintenta y manda duplicados (`payment.created`
 *    y `payment.updated` del mismo pago). Las transiciones son `updateMany` con
 *    el estado de origen en el `where`: si otro webhook ya movió la fila, el
 *    conteo es 0 y no se pisa nada.
 *
 * El webhook es público (MercadoPago no tiene JWT nuestro) y escribe por el
 * owner de Prisma, que bypassea RLS: toda la autorización es la firma más los
 * chequeos de acá.
 */
@Injectable()
export class PaymentWebhookService {
  private readonly logger = new Logger(PaymentWebhookService.name);
  /** Cuándo se le preguntó a MercadoPago por cada turno (`reconcileAppointment`). */
  private readonly lastReconcile = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mercadopago: MercadoPagoService,
    private readonly notifications: AppointmentNotificationsService,
    private readonly inApp: InAppNotificationsService,
    private readonly refunds: CancellationRefundService,
    private readonly debts: ProfessionalDebtsService,
    private readonly accounts: MercadoPagoAccountService,
  ) {}

  async handle(
    incoming: IncomingWebhook,
    secret: string | undefined,
    now: Date = new Date(),
  ): Promise<WebhookOutcome> {
    if (!secret) {
      // Procesar sin verificar es peor que no procesar: el endpoint es público.
      this.logger.error(
        'Llegó un webhook de MercadoPago pero falta MERCADOPAGO_WEBHOOK_SECRET: se descarta sin verificar.',
      );
      return 'sin-secreto-configurado';
    }

    const check = verifyWebhookSignature({
      signatureHeader: incoming.signatureHeader,
      requestId: incoming.requestId,
      dataId: incoming.dataId,
      secret,
      now,
      // Sin ventana de antigüedad: un reintento de MercadoPago llega 15 minutos
      // o más después, y rechazarlo por viejo dejaría el turno cobrado sin
      // confirmar. Ver `toleranceSeconds` en `verifyWebhookSignature`.
      toleranceSeconds: null,
    });
    if (!check.valid) {
      // Sin escribir en la base: una notificación sin firma válida no merece
      // fila, y escribir le daría a cualquiera una forma de llenar la tabla.
      this.logger.warn(
        // Tipo y profesional para poder distinguir qué notificaciones fallan
        // (formato viejo de IPN, merchant_order, pagos con split).
        `Webhook de MercadoPago rechazado (${check.reason}) para data.id=${incoming.dataId ?? 'ausente'} topic=${incoming.topic ?? 'ausente'} split=${incoming.professionalId ? 'sí' : 'no'}`,
      );
      return 'firma-invalida';
    }

    if (check.ageSeconds > SIGNATURE_TOLERANCE_SECONDS) {
      // No se rechaza, pero se deja rastro: un reintento tardío es normal, un
      // desfasaje de horas sin reintentos de por medio no lo es.
      this.logger.warn(
        `Webhook de MercadoPago con firma de hace ${Math.round(check.ageSeconds)} s para data.id=${incoming.dataId}: se procesa igual (reintento o reenvío).`,
      );
    }

    // `merchant_order` y demás no confirman nada: el pago tiene su propia
    // notificación. Sin `topic` se asume pago, que es el único tipo que se
    // suscribe en el panel.
    if (incoming.topic && incoming.topic !== 'payment') {
      return 'tipo-ignorado';
    }

    const mpPaymentId = incoming.dataId as string;

    // Si la API de MercadoPago falla, esto tira y el controller contesta 5xx:
    // es el único caso en el que queremos que MercadoPago reintente.
    // Pago con split: con el token de la plataforma MercadoPago no lo encuentra.
    // Si el profesional no tiene token (desvinculó entre el pago y el aviso, o
    // falló la renovación), se tira para que el controller conteste 5xx y
    // MercadoPago reintente: contestar 200 perdería el aviso de un pago real y
    // el turno se liberaría sin reembolso. Queda en Sentry para soporte.
    let token: string | undefined;
    if (incoming.professionalId) {
      token =
        (await this.accounts.getAccessToken(incoming.professionalId, now)) ??
        undefined;
      if (!token) {
        const message = `Webhook de un pago con split (payment_id=${mpPaymentId}) de un profesional sin token vigente (${incoming.professionalId}): se pide reintento.`;
        this.logger.error(message);
        Sentry.captureMessage(message, 'error');
        throw new ServiceUnavailableException(
          'El profesional del pago no tiene un token vigente.',
        );
      }
    }

    let mpPayment: MercadoPagoPayment;
    try {
      mpPayment = await this.mercadopago.getPayment(
        mpPaymentId,
        ...tokenArg(token),
      );
    } catch (error) {
      // 404: el pago no existe para nuestro token (credenciales de prueba
      // contra un pago real, o una notificación de otra cuenta). No es
      // transitorio, así que reintentarlo no sirve: 200 y al log.
      if (
        error instanceof MercadoPagoApiError &&
        error.providerStatus === 404
      ) {
        this.logger.error(
          `Webhook de MercadoPago firmado para un pago que este token no ve (payment_id=${mpPaymentId}).`,
        );
        return 'pago-desconocido';
      }
      throw error;
    }

    const payment = mpPayment.externalReference
      ? await this.prisma.payment.findUnique({
          where: { appointment_id: mpPayment.externalReference },
        })
      : null;

    const event = await this.prisma.paymentWebhookEvent.create({
      data: {
        payment_id: payment?.id ?? null,
        mercadopago_payment_id: mpPaymentId,
        raw_payload: incoming.payload ?? {},
        signature: incoming.signatureHeader ?? null,
      },
    });

    const outcome = await this.apply(payment, mpPayment, now);

    await this.prisma.paymentWebhookEvent.update({
      where: { id: event.id },
      // `processed` = se llegó a una decisión sobre el pago. Un pago que no
      // matchea con nada queda en false para revisarlo a mano.
      data: {
        processed: outcome !== 'pago-desconocido',
        processed_at: now,
      },
    });

    this.logger.log(
      `Webhook de MercadoPago payment_id=${mpPaymentId} status=${mpPayment.status} → ${outcome}`,
    );
    return outcome;
  }

  /**
   * Respaldo del webhook: le pregunta a MercadoPago si el turno ya tiene un
   * pago aprobado y, si lo tiene, lo aplica igual que una notificación.
   *
   * Existe porque el aviso de MercadoPago no siempre se puede usar: un pago
   * hecho desde la app escaneando el QR llegó con notificaciones que no pasaron
   * la firma, y el turno quedó sin confirmar con la plata cobrada. La pantalla
   * de espera llama a esto mientras pollea, así que el paciente ve la
   * confirmación aunque el webhook no haya servido.
   *
   * Es seguro sin firma porque no le cree nada al que llama: busca los pagos
   * con nuestro token y por el id del turno, y aplica lo mismo que el webhook
   * (idempotente, con el estado de origen en el `where`).
   *
   * Pregunta como mucho una vez cada {@link RECONCILE_INTERVAL_MS} por turno, y
   * **nunca tira**: si MercadoPago no contesta, queda para la próxima consulta
   * o para el webhook. Devuelve el resultado, o `null` si no aplicó nada.
   */
  async reconcileAppointment(
    appointmentId: string,
    now: Date = new Date(),
  ): Promise<WebhookOutcome | null> {
    const last = this.lastReconcile.get(appointmentId);
    if (last !== undefined && now.getTime() - last < RECONCILE_INTERVAL_MS) {
      return null;
    }
    this.lastReconcile.set(appointmentId, now.getTime());
    if (this.lastReconcile.size > RECONCILE_MEMORY) {
      // Un Map que solo crece: alcanza con olvidar el más viejo.
      const oldest = this.lastReconcile.keys().next().value;
      if (oldest !== undefined) this.lastReconcile.delete(oldest);
    }

    try {
      const payment = await this.prisma.payment.findUnique({
        where: { appointment_id: appointmentId },
        include: { appointment: { select: { professional_id: true } } },
      });
      if (!payment || !['PENDIENTE', 'RECHAZADO'].includes(payment.status)) {
        return null;
      }

      let token: string | undefined;
      if (payment.model === 'SPLIT') {
        token =
          (await this.accounts.getAccessToken(
            payment.appointment.professional_id,
            now,
          )) ?? undefined;
        // Sin token del profesional MercadoPago no muestra el pago: queda para
        // el webhook, que con split también lo necesita.
        if (!token) return null;
      }

      const found = await this.mercadopago.searchPayments(
        appointmentId,
        ...tokenArg(token),
      );
      const approved = found.find(
        (mp) =>
          mp.status === APPROVED_STATUS &&
          mp.externalReference === appointmentId,
      );
      if (!approved) return null;

      // La relación extra no molesta: `apply` solo lee columnas del pago.
      const outcome = await this.apply(payment, approved, now);
      this.logger.log(
        `Pago confirmado consultando a MercadoPago (sin webhook) payment_id=${approved.id} turno=${appointmentId} → ${outcome}`,
      );
      return outcome;
    } catch (error) {
      this.logger.warn(
        `No se pudo consultar a MercadoPago el pago del turno ${appointmentId}: ${String(error)}`,
      );
      return null;
    }
  }

  private async apply(
    payment: Payment | null,
    mpPayment: MercadoPagoPayment,
    now: Date,
  ): Promise<WebhookOutcome> {
    if (!payment) {
      // O la preferencia se creó sin `external_reference` (bug nuestro), o es
      // un pago de otra integración de la misma cuenta. No hay nada que
      // reintentar: 200 y queda en la bitácora sin procesar.
      this.logger.error(
        `Pago de MercadoPago ${mpPayment.id} sin Payment asociado (external_reference=${mpPayment.externalReference ?? 'ausente'}).`,
      );
      return 'pago-desconocido';
    }

    if (mpPayment.status === APPROVED_STATUS) {
      return this.approve(payment, mpPayment, now);
    }

    if (REJECTED_STATUSES.includes(mpPayment.status)) {
      // Checkout Pro deja reintentar con otra tarjeta sobre la misma
      // preferencia: un rechazo no cierra nada. Solo se marca si el pago seguía
      // pendiente, para no pisar un APROBADO que llegó antes. El turno queda
      // RESERVADO_SIN_PAGAR y lo libera el vencimiento de ENG-101.
      await this.prisma.payment.updateMany({
        where: { id: payment.id, status: 'PENDIENTE' },
        data: {
          status: 'RECHAZADO',
          mercadopago_payment_id: mpPayment.id,
          method: mpPayment.paymentMethodId,
        },
      });
      return 'pago-rechazado';
    }

    if (PENDING_STATUSES.includes(mpPayment.status)) {
      return 'pago-pendiente';
    }

    if (mpPayment.status === REFUNDED_STATUS) {
      // Llega después de un reembolso total (ENG-65). Normalmente
      // `CancellationRefundService` ya dejó el pago REEMBOLSADO y esto no
      // cambia nada; cubre el caso en que la respuesta de MercadoPago se
      // perdió, o el reembolso se hizo a mano desde su panel.
      // Solo si es el pago que quedó registrado en el turno. El reembolso de un
      // pago duplicado (ENG-144) también llega como `refunded`, y no puede
      // marcar como devuelto el pago bueno, que sigue valiendo.
      await this.prisma.payment.updateMany({
        where: {
          id: payment.id,
          status: 'APROBADO',
          mercadopago_payment_id: mpPayment.id,
        },
        data: { status: 'REEMBOLSADO' },
      });
      return 'pago-reembolsado';
    }

    if (mpPayment.status === CHARGED_BACK_STATUS) {
      return this.chargeBack(payment, mpPayment, now);
    }

    this.logger.warn(
      `Estado de MercadoPago no manejado: ${mpPayment.status} (payment_id=${mpPayment.id}).`,
    );
    return 'estado-no-manejado';
  }

  /**
   * ENG-260: el paciente desconoció el pago ante su banco y MercadoPago le
   * retuvo el monto al vendedor (con split, al profesional). El pago queda
   * `CONTRACARGO` y se avisa al administrador y al profesional.
   *
   * Solo sobre el pago que quedó registrado en el turno y que estaba cobrado
   * (también si ya se había devuelto en parte o entero: no se devuelve nada
   * más). El cambio es condicional, así que el mismo aviso dos veces no
   * duplica nada.
   */
  private async chargeBack(
    payment: Payment,
    mpPayment: MercadoPagoPayment,
    now: Date,
  ): Promise<WebhookOutcome> {
    const closed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.payment.updateMany({
        where: {
          id: payment.id,
          status: { in: ['APROBADO', 'REEMBOLSADO'] },
          mercadopago_payment_id: mpPayment.id,
        },
        data: { status: 'CONTRACARGO', charged_back_at: now },
      });
      if (count === 0) return null;
      return this.closeOpenRefunds(tx, payment.id, now);
    });
    if (!closed) return 'ya-procesado';

    this.logger.warn(
      `Contracargo sobre el pago ${mpPayment.id} (turno ${payment.appointment_id}); reembolsos abiertos cerrados: ${closed.count}.`,
    );
    Sentry.captureMessage('Contracargo de MercadoPago', {
      level: 'warning',
      tags: { area: 'pagos', outcome: 'contracargo' },
      extra: {
        mpPaymentId: mpPayment.id,
        appointmentId: payment.appointment_id,
        openRefunds: closed.count,
        refundInMercadoPago: closed.inMercadoPago,
        returnedManually: closed.returnedManually,
      },
    });
    await this.inApp.notifyAdminsChargeback(payment.id, now, {
      openRefunds: closed.count,
      openRefundsAmount: closed.amount.toNumber(),
      refundInMercadoPago: closed.inMercadoPago,
      returnedManually: closed.returnedManually,
      returnedManuallyAmount: closed.returnedManuallyAmount.toNumber(),
    });
    await this.inApp.notifyProfessional(
      payment.appointment_id,
      'CONTRACARGO',
      now,
      {
        amount: payment.amount.toString(),
        currency: payment.currency,
        // En CENTRALIZADO MercadoPago no le retiene nada al profesional.
        model: payment.model,
      },
    );
    return 'contracargo';
  }

  /**
   * Con el contracargo el banco ya le devolvió la plata al paciente: los
   * reembolsos que seguían abiertos (PENDIENTE, o RECHAZADO para devolver a
   * mano) no se reintentan ni se devuelven, y la deuda que generaron al
   * profesional se cancela, porque MercadoPago ya le retuvo el monto. En la
   * misma transacción que el cambio de estado del pago.
   *
   * El reembolso de un pago duplicado (ENG-144) es de otro pago de
   * MercadoPago: ese sigue abierto.
   *
   * Uno que ya se le devolvió a mano (ENG-261) no estaba abierto: queda como
   * está, con su nota, porque el paciente cobró dos veces (por transferencia y
   * por el banco) y eso lo absorbe MediConnect. Su deuda también se cancela: el
   * profesional ya perdió el monto con el contracargo, y cobrársela sería
   * sacárselo dos veces. Se cuenta aparte para que el aviso al administrador
   * diga cuánto hay que reclamarle al paciente.
   */
  private async closeOpenRefunds(
    tx: Prisma.TransactionClient,
    paymentId: string,
    now: Date,
  ): Promise<{
    count: number;
    amount: Prisma.Decimal;
    inMercadoPago: boolean;
    returnedManually: number;
    returnedManuallyAmount: Prisma.Decimal;
  }> {
    const affected = await tx.refund.findMany({
      where: {
        payment_id: paymentId,
        status: { in: ['PENDIENTE', 'RECHAZADO'] },
        OR: [
          { reason: null },
          { NOT: { reason: { startsWith: DUPLICATE_REFUND_PREFIX } } },
        ],
      },
      select: {
        id: true,
        amount: true,
        status: true,
        mercadopago_refund_id: true,
        manual_returned_at: true,
      },
    });
    const open = affected.filter((r) => r.manual_returned_at === null);
    const returned = affected.filter((r) => r.manual_returned_at !== null);
    const sum = (rows: typeof affected) =>
      rows.reduce((acc, r) => acc.plus(r.amount), new Prisma.Decimal(0));
    const result = {
      count: open.length,
      amount: sum(open),
      // Uno ya pedido en MercadoPago lo puede acreditar igual: que lo revisen.
      inMercadoPago: open.some(
        (r) => r.status === 'PENDIENTE' && r.mercadopago_refund_id !== null,
      ),
      returnedManually: returned.length,
      returnedManuallyAmount: sum(returned),
    };
    if (affected.length === 0) return result;

    if (open.length > 0) {
      const ids = open.map((r) => r.id);
      // `reason` no se toca: es la clave con la que se buscan algunas filas.
      await tx.refund.updateMany({
        where: { id: { in: ids }, status: 'PENDIENTE' },
        data: {
          status: 'RECHAZADO',
          processed_at: now,
          last_error: CHARGEBACK_REFUND_NOTE,
        },
      });
      await tx.refund.updateMany({
        where: { id: { in: ids }, status: 'RECHAZADO' },
        data: { last_error: CHARGEBACK_REFUND_NOTE },
      });
    }

    const debts = await tx.professionalDebt.findMany({
      where: {
        refund_id: { in: affected.map((r) => r.id) },
        status: 'ABIERTA',
      },
      select: { id: true, refund_id: true, amount: true, balance: true },
    });
    for (const debt of debts) {
      const { count } = await tx.professionalDebt.updateMany({
        where: { id: debt.id, status: 'ABIERTA' },
        data: { balance: 0, status: 'SALDADA', settled_at: now },
      });
      if (count === 0) continue;
      await tx.auditLog.create({
        data: {
          actor_id: null,
          action: DEBT_AUDIT_ACTIONS.cancelledByChargeback,
          resource_type: 'professional_debts',
          resource_id: debt.id,
          metadata: {
            refundId: debt.refund_id,
            paymentId,
            balance: debt.balance.toString(),
            // Lo que ya se le había descontado: hay que devolvérselo a mano.
            recovered: debt.amount.minus(debt.balance).toString(),
          },
        },
      });
    }

    return result;
  }

  private async approve(
    payment: Payment,
    mpPayment: MercadoPagoPayment,
    now: Date,
  ): Promise<WebhookOutcome> {
    // El monto lo fija nuestra preferencia, pero se compara igual: es lo que
    // MercadoPago efectivamente cobró, y confirmar un turno por menos de lo que
    // vale no se arregla después.
    const paidEnough =
      mpPayment.currencyId === payment.currency &&
      new Prisma.Decimal(mpPayment.transactionAmount).gte(payment.amount);
    if (!paidEnough) {
      this.logger.error(
        `Pago ${mpPayment.id} aprobado por ${mpPayment.transactionAmount} ${mpPayment.currencyId}, el turno ${payment.appointment_id} vale ${payment.amount.toString()} ${payment.currency}. No se confirma.`,
      );
      // Plata cobrada sin turno y sin devolución automática: que no quede solo
      // en el log.
      Sentry.captureMessage(
        'Pago de MercadoPago que no coincide con el turno: hay que devolverlo a mano',
        {
          level: 'error',
          tags: { area: 'pagos', outcome: 'monto-no-coincide' },
          extra: {
            mpPaymentId: mpPayment.id,
            appointmentId: payment.appointment_id,
            amount: mpPayment.transactionAmount,
            currency: mpPayment.currencyId,
          },
        },
      );
      return 'monto-no-coincide';
    }

    const breakdown = breakdownOf(payment, mpPayment);
    const plannedRecovery = payment.debt_recovered_amount;

    const outcome = await this.prisma.$transaction(async (tx) => {
      // RECHAZADO también es origen válido: un intento rechazado seguido de uno
      // aprobado sobre la misma preferencia.
      const paid = await tx.payment.updateMany({
        where: { id: payment.id, status: { in: ['PENDIENTE', 'RECHAZADO'] } },
        data: {
          status: 'APROBADO',
          mercadopago_payment_id: mpPayment.id,
          method: mpPayment.paymentMethodId,
          confirmed_at: mpPayment.approvedAt
            ? new Date(mpPayment.approvedAt)
            : now,
          ...breakdown,
          // Lo planificado al crear el link se reemplaza por lo que se aplica
          // de verdad, abajo, si el turno se confirma.
          ...(plannedRecovery != null ? { debt_recovered_amount: 0 } : {}),
        },
      });
      if (paid.count === 0) {
        // O es la misma notificación repetida (idempotente), o es **otro** pago
        // aprobado sobre un turno que ya estaba pago: dos pestañas, dos pagos
        // (ENG-144). Se lee de nuevo dentro de la transacción porque lo que se
        // leyó antes puede haber cambiado con otra notificación concurrente.
        const current = await tx.payment.findUnique({
          where: { id: payment.id },
          select: { status: true, mercadopago_payment_id: true },
        });
        const duplicate =
          current?.mercadopago_payment_id != null &&
          current.mercadopago_payment_id !== mpPayment.id &&
          ['APROBADO', 'REEMBOLSADO'].includes(current.status);
        return duplicate
          ? ('pago-duplicado' as const)
          : ('ya-procesado' as const);
      }

      // Solo un turno que sigue esperando el pago pasa a CONFIRMADO. Si entre
      // la reserva y el pago el paciente lo canceló o ENG-101 lo liberó, el
      // pago queda APROBADO pero el turno no revive: se devuelve entero
      // después del commit (ENG-144).
      const confirmed = await tx.appointment.updateMany({
        where: { id: payment.appointment_id, status: 'RESERVADO_SIN_PAGAR' },
        data: { status: 'CONFIRMADO', updated_at: now },
      });
      if (confirmed.count === 0) {
        this.logger.error(
          `Pago ${mpPayment.id} aprobado pero el turno ${payment.appointment_id} ya no estaba RESERVADO_SIN_PAGAR: se devuelve.`,
        );
        // La fila del reembolso se anota en el mismo commit que el pago: si el
        // proceso muere antes de llamar a MercadoPago, el reintento de la
        // notificación (`ya-procesado`) la encuentra y lo completa.
        // INVARIANTE (ENG-180): no puede haber un pago APROBADO sobre un turno
        // inactivo sin esta fila. `CancellationRefundService` la usa para no
        // pedir una segunda devolución al cancelar: si algún día se aprueba el
        // pago fuera de esta transacción, se devuelve dos veces. El índice
        // único `refunds_payment_reason_uq` solo frena el duplicado exacto.
        await tx.refund.create({
          data: {
            payment_id: payment.id,
            amount: new Prisma.Decimal(mpPayment.transactionAmount),
            reason: `PAGO_SOBRE_TURNO_INACTIVO:${mpPayment.id}`,
          },
        });
        return 'turno-no-confirmable' as const;
      }

      // ENG-210 (ADR-019 §5): se descuenta la deuda del profesional, hasta lo
      // planificado al crear el link. Solo con el turno confirmado: un pago que
      // se devuelve no salda nada.
      if (plannedRecovery?.gt(0)) {
        const { professional_id } = await tx.appointment.findUniqueOrThrow({
          where: { id: payment.appointment_id },
          select: { professional_id: true },
        });
        const recovered = await this.debts.applyRecovery(tx, {
          professionalId: professional_id,
          paymentId: payment.id,
          max: plannedRecovery,
          now,
        });
        const net = breakdown.net_amount as Prisma.Decimal | null | undefined;
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            debt_recovered_amount: recovered,
            ...(net ? { net_amount: net.minus(recovered) } : {}),
          },
        });
      }
      return 'turno-confirmado' as const;
    });

    // Después del commit: el mail no puede salir por un turno que la
    // transacción terminó no confirmando. Sin `await`: la respuesta a
    // MercadoPago no espera a Resend (hasta 10 s de timeout). Nunca tira, y si
    // falla lo reintenta el job de recordatorios (ENG-68).
    // Plata cobrada sin un turno a cambio: se devuelve entera (ENG-144). Va
    // después del commit porque llama a MercadoPago, y nunca tira.
    if (outcome === 'pago-duplicado' || outcome === 'turno-no-confirmable') {
      const reason =
        outcome === 'pago-duplicado'
          ? 'PAGO_DUPLICADO'
          : 'PAGO_SOBRE_TURNO_INACTIVO';
      this.logger.warn(
        `Pago ${mpPayment.id} del turno ${payment.appointment_id} no se aplica (${outcome}): se devuelve entero.`,
      );
      Sentry.captureMessage(
        `Pago de MercadoPago que no se aplica (${outcome})`,
        {
          level: 'warning',
          tags: { area: 'pagos', outcome },
          extra: {
            mpPaymentId: mpPayment.id,
            appointmentId: payment.appointment_id,
            amount: mpPayment.transactionAmount,
          },
        },
      );
      await this.refunds.refundUnappliedPayment(
        {
          paymentId: payment.id,
          mpPaymentId: mpPayment.id,
          amount: mpPayment.transactionAmount,
          reason,
          // El duplicado no toca la fila del turno: es del primer pago, que
          // sigue valiendo. El pago sobre un turno inactivo sí es el de la fila.
          markPaymentRefunded: outcome === 'turno-no-confirmable',
        },
        now,
      );
    }

    // Reintento tras una caída entre el commit y el reembolso: el pago sobre un
    // turno inactivo dejó su fila en `refunds` dentro de la transacción, y si
    // sigue sin `PROCESADO` se vuelve a pedir (es idempotente, ver
    // `refundUnappliedPayment`).
    if (outcome === 'ya-procesado') {
      const pending = await this.prisma.refund.findFirst({
        where: {
          payment_id: payment.id,
          reason: `PAGO_SOBRE_TURNO_INACTIVO:${mpPayment.id}`,
          status: { not: 'PROCESADO' },
          // ENG-260: después de un contracargo no se pide nada más.
          payment: { status: { not: 'CONTRACARGO' } },
        },
        select: { id: true },
      });
      if (pending) {
        await this.refunds.refundUnappliedPayment(
          {
            paymentId: payment.id,
            mpPaymentId: mpPayment.id,
            amount: mpPayment.transactionAmount,
            reason: 'PAGO_SOBRE_TURNO_INACTIVO',
            markPaymentRefunded: true,
          },
          now,
        );
      }
    }

    if (outcome === 'turno-confirmado') {
      void this.notifications.sendConfirmation(payment.appointment_id, now);
      // El aviso in-app al profesional sí se espera: es un INSERT local, no
      // una API externa. También nunca tira (ENG-69).
      await this.inApp.notifyProfessional(
        payment.appointment_id,
        'PAGO_CONFIRMADO',
        now,
      );
      // ENG-199: el paciente también se entera, no solo por la pantalla.
      await this.inApp.notifyPatientPaymentApproved(
        payment.appointment_id,
        now,
      );
    }
    return outcome;
  }
}

/**
 * ENG-210 — Lo que informa MercadoPago al acreditar, para la conciliación
 * (ADR-019 §7): costo del medio de pago, fecha de liberación, cuenta que cobró
 * y el neto del profesional. Un pago anterior a la comisión (sin porcentaje) no
 * tiene neto: queda marcado como tal.
 */
export function breakdownOf(
  payment: Pick<Payment, 'amount' | 'commission_percent'>,
  mpPayment: Pick<
    MercadoPagoPayment,
    'mercadopagoFee' | 'moneyReleaseDate' | 'collectorId'
  >,
): Prisma.PaymentUpdateManyMutationInput {
  const data: Prisma.PaymentUpdateManyMutationInput = {
    mercadopago_fee: mpPayment.mercadopagoFee,
    money_release_date: mpPayment.moneyReleaseDate
      ? new Date(mpPayment.moneyReleaseDate)
      : null,
    collector_id: mpPayment.collectorId,
  };
  if (payment.commission_percent != null) {
    const breakdown = paymentBreakdown({
      gross: payment.amount,
      commissionPercent: payment.commission_percent,
      mercadopagoFee: mpPayment.mercadopagoFee,
    });
    data.commission_amount = breakdown.commission;
    data.net_amount = breakdown.net;
  }
  return data;
}
