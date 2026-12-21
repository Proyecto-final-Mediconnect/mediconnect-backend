import { createHmac } from 'node:crypto';
import * as Sentry from '@sentry/nestjs';
import { Prisma } from '../../generated/prisma/client';
import { buildManifest } from './mercadopago-signature';
import { HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import {
  MercadoPagoApiError,
  type MercadoPagoPayment,
} from './mercadopago.service';
import {
  breakdownOf,
  IncomingWebhook,
  PaymentWebhookService,
  RECONCILE_INTERVAL_MS,
  CHARGEBACK_REFUND_NOTE,
} from './payment-webhook.service';

jest.mock('@sentry/nestjs', () => ({ captureMessage: jest.fn() }));

const SECRET = 'webhook-secret';
const NOW = new Date('2026-10-01T15:00:00Z');
const TS = String(Math.floor(NOW.getTime() / 1000));
const APPOINTMENT_ID = '11111111-1111-1111-1111-111111111111';
const MP_PAYMENT_ID = '123456789';

function signed(
  overrides: Partial<IncomingWebhook> = {},
  ts = TS,
): IncomingWebhook {
  const requestId = 'req-1';
  const v1 = createHmac('sha256', SECRET)
    .update(buildManifest(MP_PAYMENT_ID, requestId, ts))
    .digest('hex');
  return {
    signatureHeader: `ts=${ts},v1=${v1}`,
    requestId,
    dataId: MP_PAYMENT_ID,
    topic: 'payment',
    payload: { type: 'payment', data: { id: MP_PAYMENT_ID } },
    ...overrides,
  };
}

function mpPayment(
  overrides: Partial<MercadoPagoPayment> = {},
): MercadoPagoPayment {
  return {
    id: MP_PAYMENT_ID,
    status: 'approved',
    statusDetail: 'accredited',
    transactionAmount: 15000,
    currencyId: 'ARS',
    externalReference: APPOINTMENT_ID,
    paymentMethodId: 'visa',
    approvedAt: '2026-10-01T14:59:00Z',
    mercadopagoFee: null,
    moneyReleaseDate: null,
    collectorId: null,
    marketplaceFee: null,
    transactionAmountRefunded: 0,
    ...overrides,
  };
}

const PAYMENT_ROW = {
  id: 'pay-1',
  appointment_id: APPOINTMENT_ID,
  amount: new Prisma.Decimal('15000.00'),
  currency: 'ARS',
  status: 'PENDIENTE',
};

describe('breakdownOf (ENG-210)', () => {
  const MP = {
    mercadopagoFee: 980.55,
    moneyReleaseDate: '2026-10-15T12:00:00.000-03:00',
    collectorId: '555',
  };

  it('test_should_store_fee_release_and_net_given_payment_with_commission', () => {
    const data = breakdownOf(
      {
        amount: new Prisma.Decimal('15000.00'),
        commission_percent: new Prisma.Decimal(10),
      },
      MP,
    );

    expect(data.mercadopago_fee).toBe(980.55);
    expect(data.money_release_date).toEqual(
      new Date('2026-10-15T15:00:00.000Z'),
    );
    expect(data.collector_id).toBe('555');
    expect(data.commission_amount).toEqual(new Prisma.Decimal('1500'));
    // 15000 − 1500 − 980,55
    expect(data.net_amount).toEqual(new Prisma.Decimal('12519.45'));
  });

  it('test_should_not_compute_net_given_legacy_payment_without_commission', () => {
    const data = breakdownOf(
      { amount: new Prisma.Decimal('15000.00'), commission_percent: null },
      MP,
    );

    expect(data.mercadopago_fee).toBe(980.55);
    expect(data).not.toHaveProperty('net_amount');
    expect(data).not.toHaveProperty('commission_amount');
  });

  it('test_should_leave_net_null_given_mp_without_fee_details', () => {
    const data = breakdownOf(
      {
        amount: new Prisma.Decimal('15000.00'),
        commission_percent: new Prisma.Decimal(5),
      },
      { mercadopagoFee: null, moneyReleaseDate: null, collectorId: null },
    );

    expect(data.commission_amount).toEqual(new Prisma.Decimal('750'));
    expect(data.net_amount).toBeNull();
    expect(data.money_release_date).toBeNull();
  });
});

describe('PaymentWebhookService', () => {
  let prisma: {
    payment: {
      findUnique: jest.Mock;
      updateMany: jest.Mock;
      update: jest.Mock;
    };
    refund: {
      create: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
    professionalDebt: { findMany: jest.Mock; updateMany: jest.Mock };
    auditLog: { create: jest.Mock };
    appointment: { updateMany: jest.Mock; findUniqueOrThrow: jest.Mock };
    paymentWebhookEvent: { create: jest.Mock; update: jest.Mock };
    $transaction: jest.Mock;
  };
  let mercadopago: { getPayment: jest.Mock; searchPayments: jest.Mock };
  let accounts: { getAccessToken: jest.Mock; tokenForPayment: jest.Mock };
  let notifications: { sendConfirmation: jest.Mock };
  let inApp: {
    notifyProfessional: jest.Mock;
    notifyPatientPaymentApproved: jest.Mock;
    notifyAdminsChargeback: jest.Mock;
  };
  let refunds: { refundUnappliedPayment: jest.Mock };
  let debts: { applyRecovery: jest.Mock };
  let service: PaymentWebhookService;

  beforeEach(() => {
    prisma = {
      payment: {
        findUnique: jest.fn().mockResolvedValue(PAYMENT_ROW),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      refund: {
        create: jest.fn().mockResolvedValue({ id: 'ref-1' }),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      professionalDebt: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      appointment: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ professional_id: 'pro-1' }),
      },
      paymentWebhookEvent: {
        create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    mercadopago = {
      getPayment: jest.fn().mockResolvedValue(mpPayment()),
      searchPayments: jest.fn().mockResolvedValue([]),
    };
    accounts = {
      getAccessToken: jest.fn().mockResolvedValue(undefined),
      tokenForPayment: jest.fn().mockResolvedValue(undefined),
    };
    notifications = {
      sendConfirmation: jest.fn().mockResolvedValue(undefined),
    };
    inApp = {
      notifyProfessional: jest.fn().mockResolvedValue(undefined),
      notifyPatientPaymentApproved: jest.fn().mockResolvedValue(undefined),
      notifyAdminsChargeback: jest.fn().mockResolvedValue(undefined),
    };
    refunds = {
      refundUnappliedPayment: jest.fn().mockResolvedValue('PROCESADO'),
    };
    debts = {
      applyRecovery: jest.fn().mockResolvedValue(new Prisma.Decimal(0)),
    };
    service = new PaymentWebhookService(
      prisma as never,
      mercadopago as never,
      notifications as never,
      inApp as never,
      refunds as never,
      debts as never,
      accounts as never,
    );
  });

  it('pago aprobado: marca el Payment APROBADO y confirma el turno', async () => {
    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'turno-confirmado',
    );

    expect(mercadopago.getPayment).toHaveBeenCalledWith(MP_PAYMENT_ID);
    expect(prisma.payment.findUnique).toHaveBeenCalledWith({
      where: { appointment_id: APPOINTMENT_ID },
    });
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', status: { in: ['PENDIENTE', 'RECHAZADO'] } },
      data: expect.objectContaining({
        status: 'APROBADO',
        mercadopago_payment_id: MP_PAYMENT_ID,
        method: 'visa',
        confirmed_at: new Date('2026-10-01T14:59:00Z'),
      }),
    });
    expect(prisma.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: APPOINTMENT_ID, status: 'RESERVADO_SIN_PAGAR' },
      data: { status: 'CONFIRMADO', updated_at: NOW },
    });
    expect(prisma.paymentWebhookEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payment_id: 'pay-1',
        mercadopago_payment_id: MP_PAYMENT_ID,
      }),
    });
    expect(prisma.paymentWebhookEvent.update).toHaveBeenCalledWith({
      where: { id: 'evt-1' },
      data: { processed: true, processed_at: NOW },
    });
  });

  describe('split (ENG-210)', () => {
    const PRO = '22222222-2222-4222-8222-222222222222';

    it('test_should_fetch_payment_with_professional_token_given_split_webhook', async () => {
      accounts.getAccessToken.mockResolvedValue('TOKEN-PRO');

      await expect(
        service.handle(signed({ professionalId: PRO }), SECRET, NOW),
      ).resolves.toBe('turno-confirmado');

      expect(accounts.getAccessToken).toHaveBeenCalledWith(PRO, NOW);
      expect(mercadopago.getPayment).toHaveBeenCalledWith(
        MP_PAYMENT_ID,
        'TOKEN-PRO',
      );
    });

    it('test_should_ask_for_retry_given_split_webhook_without_valid_token', async () => {
      // 5xx: MercadoPago reintenta. Con 200 se perdería el aviso de un pago real.
      await expect(
        service.handle(signed({ professionalId: PRO }), SECRET, NOW),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(mercadopago.getPayment).not.toHaveBeenCalled();
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });
  });

  it('firma inválida: no consulta a MercadoPago ni escribe en la base', async () => {
    const outcome = await service.handle(
      signed({ signatureHeader: `ts=${TS},v1=${'0'.repeat(64)}` }),
      SECRET,
      NOW,
    );

    expect(outcome).toBe('firma-invalida');
    expect(mercadopago.getPayment).not.toHaveBeenCalled();
    expect(prisma.paymentWebhookEvent.create).not.toHaveBeenCalled();
  });

  it('sin secreto configurado: descarta sin verificar', async () => {
    await expect(service.handle(signed(), undefined, NOW)).resolves.toBe(
      'sin-secreto-configurado',
    );
    expect(mercadopago.getPayment).not.toHaveBeenCalled();
  });

  it('notificación de otro tipo (merchant_order): se ignora', async () => {
    await expect(
      service.handle(signed({ topic: 'merchant_order' }), SECRET, NOW),
    ).resolves.toBe('tipo-ignorado');
    expect(mercadopago.getPayment).not.toHaveBeenCalled();
  });

  it('webhook duplicado: si el Payment ya estaba APROBADO no toca el turno', async () => {
    prisma.payment.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'ya-procesado',
    );
    expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
  });

  describe('recupero de deuda del profesional (ENG-210, ADR-019 §5)', () => {
    const withRecovery = {
      ...PAYMENT_ROW,
      commission_percent: new Prisma.Decimal(10),
      debt_recovered_amount: new Prisma.Decimal(7500),
    };

    it('test_should_apply_planned_recovery_and_reduce_net_given_confirmed_payment', async () => {
      prisma.payment.findUnique.mockResolvedValue(withRecovery);
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ mercadopagoFee: 900 }),
      );
      debts.applyRecovery.mockResolvedValue(new Prisma.Decimal(5000));

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'turno-confirmado',
      );

      expect(debts.applyRecovery).toHaveBeenCalledWith(prisma, {
        professionalId: 'pro-1',
        paymentId: 'pay-1',
        max: new Prisma.Decimal(7500),
        now: NOW,
      });
      // Lo aplicado reemplaza a lo planificado, y el neto lo descuenta:
      // 15000 − 1500 − 900 − 5000.
      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: {
          debt_recovered_amount: new Prisma.Decimal(5000),
          net_amount: new Prisma.Decimal(7600),
        },
      });
    });

    it('test_should_not_recover_given_payment_on_inactive_appointment', async () => {
      prisma.payment.findUnique.mockResolvedValue(withRecovery);
      prisma.appointment.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'turno-no-confirmable',
      );

      // Se devuelve entero: no salda nada, y lo planificado queda en 0.
      expect(debts.applyRecovery).not.toHaveBeenCalled();
      expect(prisma.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ debt_recovered_amount: 0 }),
        }),
      );
    });

    it('test_should_not_touch_debts_given_no_planned_recovery', async () => {
      await service.handle(signed(), SECRET, NOW);

      expect(debts.applyRecovery).not.toHaveBeenCalled();
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });
  });

  it('pago aprobado de un turno ya cancelado: no lo revive', async () => {
    prisma.appointment.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'turno-no-confirmable',
    );
    // Y no se le confirma por mail un turno que no se confirmó.
    expect(notifications.sendConfirmation).not.toHaveBeenCalled();
    expect(inApp.notifyProfessional).not.toHaveBeenCalled();
    expect(inApp.notifyPatientPaymentApproved).not.toHaveBeenCalled();
  });

  describe('pagos que no se aplican a un turno (ENG-144)', () => {
    it('pago aprobado de un turno ya cancelado: se devuelve entero y la fila queda REEMBOLSADO', async () => {
      prisma.appointment.updateMany.mockResolvedValue({ count: 0 });

      await service.handle(signed(), SECRET, NOW);

      expect(refunds.refundUnappliedPayment).toHaveBeenCalledWith(
        {
          paymentId: 'pay-1',
          mpPaymentId: MP_PAYMENT_ID,
          amount: 15000,
          reason: 'PAGO_SOBRE_TURNO_INACTIVO',
          markPaymentRefunded: true,
        },
        NOW,
      );
    });

    it('el pago sobre un turno inactivo deja su fila de reembolso en el mismo commit', async () => {
      prisma.appointment.updateMany.mockResolvedValue({ count: 0 });

      await service.handle(signed(), SECRET, NOW);

      expect(prisma.refund.create).toHaveBeenCalledWith({
        data: {
          payment_id: 'pay-1',
          amount: new Prisma.Decimal(15000),
          reason: `PAGO_SOBRE_TURNO_INACTIVO:${MP_PAYMENT_ID}`,
        },
      });
    });

    it('el pago se aprueba y la fila de reembolso se anota en la misma transacción (invariante ENG-180)', async () => {
      // `tx` distinto de `prisma`: lo que no pase por él quedaría fuera del commit.
      const tx = {
        payment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        appointment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        refund: { create: jest.fn().mockResolvedValue({ id: 'ref-1' }) },
      };
      prisma.$transaction.mockImplementation((fn: (t: unknown) => unknown) =>
        fn(tx),
      );

      await service.handle(signed(), SECRET, NOW);

      expect(tx.payment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'APROBADO' }),
        }),
      );
      expect(tx.refund.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          payment_id: 'pay-1',
          reason: `PAGO_SOBRE_TURNO_INACTIVO:${MP_PAYMENT_ID}`,
        }),
      });
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
      expect(prisma.refund.create).not.toHaveBeenCalled();
    });

    it('si el proceso murió antes de devolver, el reintento ya-procesado lo completa', async () => {
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });
      prisma.payment.findUnique
        .mockResolvedValueOnce(PAYMENT_ROW)
        .mockResolvedValueOnce({
          status: 'APROBADO',
          mercadopago_payment_id: MP_PAYMENT_ID,
        });
      prisma.refund.findFirst.mockResolvedValue({ id: 'ref-1' });

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'ya-procesado',
      );

      expect(refunds.refundUnappliedPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          mpPaymentId: MP_PAYMENT_ID,
          reason: 'PAGO_SOBRE_TURNO_INACTIVO',
          markPaymentRefunded: true,
        }),
        NOW,
      );
    });

    it('un segundo pago aprobado con otro id es un duplicado: se devuelve sin tocar el primero', async () => {
      // La fila ya quedó APROBADO con el primer pago.
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });
      prisma.payment.findUnique
        .mockResolvedValueOnce(PAYMENT_ROW)
        .mockResolvedValueOnce({
          status: 'APROBADO',
          mercadopago_payment_id: 'primer-pago',
        });

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'pago-duplicado',
      );

      expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
      expect(refunds.refundUnappliedPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          mpPaymentId: MP_PAYMENT_ID,
          reason: 'PAGO_DUPLICADO',
          markPaymentRefunded: false,
        }),
        NOW,
      );
      expect(notifications.sendConfirmation).not.toHaveBeenCalled();
    });

    it('la misma notificación repetida sigue siendo idempotente: no es un duplicado', async () => {
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });
      prisma.payment.findUnique
        .mockResolvedValueOnce(PAYMENT_ROW)
        .mockResolvedValueOnce({
          status: 'APROBADO',
          mercadopago_payment_id: MP_PAYMENT_ID,
        });

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'ya-procesado',
      );
      expect(refunds.refundUnappliedPayment).not.toHaveBeenCalled();
    });

    it('un turno confirmado normal no devuelve nada', async () => {
      await service.handle(signed(), SECRET, NOW);

      expect(refunds.refundUnappliedPayment).not.toHaveBeenCalled();
    });
  });

  it('al confirmar el turno avisa in-app al profesional (ENG-69)', async () => {
    await service.handle(signed(), SECRET, NOW);

    expect(inApp.notifyProfessional).toHaveBeenCalledWith(
      APPOINTMENT_ID,
      'PAGO_CONFIRMADO',
      NOW,
    );
  });

  it('al confirmar el turno le avisa in-app al paciente que se acreditó (ENG-199)', async () => {
    await service.handle(signed(), SECRET, NOW);

    expect(inApp.notifyPatientPaymentApproved).toHaveBeenCalledWith(
      APPOINTMENT_ID,
      NOW,
    );
  });

  it('al confirmar el turno manda el email de confirmación (ENG-68)', async () => {
    await service.handle(signed(), SECRET, NOW);

    expect(notifications.sendConfirmation).toHaveBeenCalledWith(
      APPOINTMENT_ID,
      NOW,
    );
  });

  it('no espera al mail para contestarle a MercadoPago', async () => {
    notifications.sendConfirmation.mockReturnValue(new Promise(() => {}));

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'turno-confirmado',
    );
  });

  it('un webhook repetido no vuelve a mandar la confirmación', async () => {
    prisma.payment.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'ya-procesado',
    );
    expect(notifications.sendConfirmation).not.toHaveBeenCalled();
    expect(inApp.notifyProfessional).not.toHaveBeenCalled();
    expect(inApp.notifyPatientPaymentApproved).not.toHaveBeenCalled();
  });

  it('monto menor al del turno: no confirma', async () => {
    mercadopago.getPayment.mockResolvedValue(
      mpPayment({ transactionAmount: 100 }),
    );

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'monto-no-coincide',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('no coincide'),
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('moneda distinta: no confirma', async () => {
    mercadopago.getPayment.mockResolvedValue(mpPayment({ currencyId: 'USD' }));

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'monto-no-coincide',
    );
  });

  it('pago rechazado: marca RECHAZADO solo si seguía PENDIENTE y no toca el turno', async () => {
    mercadopago.getPayment.mockResolvedValue(
      mpPayment({ status: 'rejected', approvedAt: null }),
    );

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'pago-rechazado',
    );
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', status: 'PENDIENTE' },
      data: expect.objectContaining({ status: 'RECHAZADO' }),
    });
    expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
  });

  it('pago reembolsado: marca REEMBOLSADO solo si estaba APROBADO (ENG-65)', async () => {
    mercadopago.getPayment.mockResolvedValue(mpPayment({ status: 'refunded' }));

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'pago-reembolsado',
    );
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'pay-1',
        status: 'APROBADO',
        mercadopago_payment_id: MP_PAYMENT_ID,
      },
      data: { status: 'REEMBOLSADO' },
    });
    expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
  });

  describe('contracargos (ENG-260)', () => {
    beforeEach(() => {
      prisma.payment.findUnique.mockResolvedValue({
        ...PAYMENT_ROW,
        status: 'APROBADO',
        model: 'SPLIT',
      });
    });

    it('test_should_tell_professional_model_given_centralized_chargeback', async () => {
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ status: 'charged_back' }),
      );
      prisma.payment.findUnique.mockResolvedValue({
        ...PAYMENT_ROW,
        status: 'APROBADO',
        model: 'CENTRALIZADO',
      });

      await service.handle(signed(), SECRET, NOW);

      expect(inApp.notifyProfessional).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'CONTRACARGO',
        NOW,
        expect.objectContaining({ model: 'CENTRALIZADO' }),
      );
    });

    it('test_should_mark_payment_charged_back_given_mercadopago_chargeback_notification', async () => {
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ status: 'charged_back' }),
      );

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'contracargo',
      );
      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'pay-1',
          status: { in: ['APROBADO', 'REEMBOLSADO'] },
          mercadopago_payment_id: MP_PAYMENT_ID,
        },
        data: { status: 'CONTRACARGO', charged_back_at: NOW },
      });
      expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
      expect(refunds.refundUnappliedPayment).not.toHaveBeenCalled();
    });

    it('test_should_notify_admins_and_professional_given_chargeback', async () => {
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ status: 'charged_back' }),
      );

      await service.handle(signed(), SECRET, NOW);

      expect(inApp.notifyAdminsChargeback).toHaveBeenCalledWith('pay-1', NOW, {
        openRefunds: 0,
        openRefundsAmount: 0,
        refundInMercadoPago: false,
        returnedManually: 0,
        returnedManuallyAmount: 0,
      });
      expect(inApp.notifyProfessional).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'CONTRACARGO',
        NOW,
        { amount: '15000', currency: 'ARS', model: 'SPLIT' },
      );
    });

    it('test_should_close_open_refunds_and_cancel_debt_given_chargeback', async () => {
      // El caso de ENG-261: un reembolso con split que quedó RECHAZADO (con
      // deuda) y otro todavía PENDIENTE en MercadoPago.
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ status: 'charged_back' }),
      );
      prisma.refund.findMany.mockResolvedValue([
        {
          id: 'ref-rechazado',
          amount: new Prisma.Decimal('9000'),
          status: 'RECHAZADO',
          mercadopago_refund_id: null,
          manual_returned_at: null,
        },
        {
          id: 'ref-pendiente',
          amount: new Prisma.Decimal('6000'),
          status: 'PENDIENTE',
          mercadopago_refund_id: 'mp-ref-1',
          manual_returned_at: null,
        },
      ]);
      prisma.professionalDebt.findMany.mockResolvedValue([
        {
          id: 'deuda-1',
          refund_id: 'ref-rechazado',
          amount: new Prisma.Decimal('8100'),
          balance: new Prisma.Decimal('8100'),
        },
      ]);

      await service.handle(signed(), SECRET, NOW);

      // Excluye los reembolsos de un pago duplicado: son de otro pago.
      expect(prisma.refund.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            payment_id: 'pay-1',
            status: { in: ['PENDIENTE', 'RECHAZADO'] },
          }),
        }),
      );
      expect(prisma.refund.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['ref-rechazado', 'ref-pendiente'] },
          status: 'PENDIENTE',
        },
        data: {
          status: 'RECHAZADO',
          processed_at: NOW,
          last_error: CHARGEBACK_REFUND_NOTE,
        },
      });
      expect(prisma.professionalDebt.updateMany).toHaveBeenCalledWith({
        where: { id: 'deuda-1', status: 'ABIERTA' },
        data: { balance: 0, status: 'SALDADA', settled_at: NOW },
      });
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'PROFESSIONAL_DEBT_CANCELLED_CHARGEBACK',
          resource_id: 'deuda-1',
        }),
      });
      expect(inApp.notifyAdminsChargeback).toHaveBeenCalledWith('pay-1', NOW, {
        openRefunds: 2,
        openRefundsAmount: 15000,
        refundInMercadoPago: true,
        returnedManually: 0,
        returnedManuallyAmount: 0,
      });
    });

    it('test_should_warn_admin_and_cancel_debt_given_chargeback_after_manual_return', async () => {
      // ENG-261: ya se le había transferido al paciente y además el banco le
      // devolvió el pago. El reembolso queda como está y el admin se entera.
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ status: 'charged_back' }),
      );
      prisma.refund.findMany.mockResolvedValue([
        {
          id: 'ref-devuelto',
          amount: new Prisma.Decimal('9000'),
          status: 'RECHAZADO',
          mercadopago_refund_id: null,
          manual_returned_at: new Date('2026-12-10T12:00:00Z'),
        },
      ]);
      prisma.professionalDebt.findMany.mockResolvedValue([
        {
          id: 'deuda-1',
          refund_id: 'ref-devuelto',
          amount: new Prisma.Decimal('8100'),
          balance: new Prisma.Decimal('8100'),
        },
      ]);

      await service.handle(signed(), SECRET, NOW);

      expect(prisma.refund.updateMany).not.toHaveBeenCalled();
      expect(prisma.professionalDebt.updateMany).toHaveBeenCalledWith({
        where: { id: 'deuda-1', status: 'ABIERTA' },
        data: { balance: 0, status: 'SALDADA', settled_at: NOW },
      });
      expect(inApp.notifyAdminsChargeback).toHaveBeenCalledWith('pay-1', NOW, {
        openRefunds: 0,
        openRefundsAmount: 0,
        refundInMercadoPago: false,
        returnedManually: 1,
        returnedManuallyAmount: 9000,
      });
    });

    it('test_should_not_duplicate_given_same_chargeback_notification_twice', async () => {
      mercadopago.getPayment.mockResolvedValue(
        mpPayment({ status: 'charged_back' }),
      );
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
        'ya-procesado',
      );
      expect(prisma.refund.findMany).not.toHaveBeenCalled();
      expect(inApp.notifyAdminsChargeback).not.toHaveBeenCalled();
      expect(inApp.notifyProfessional).not.toHaveBeenCalled();
    });
  });

  it('pago pendiente: solo queda en la bitácora', async () => {
    mercadopago.getPayment.mockResolvedValue(
      mpPayment({ status: 'in_process', approvedAt: null }),
    );

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'pago-pendiente',
    );
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(prisma.paymentWebhookEvent.create).toHaveBeenCalled();
  });

  it('pago sin Payment asociado: queda en la bitácora sin procesar', async () => {
    prisma.payment.findUnique.mockResolvedValue(null);

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'pago-desconocido',
    );
    expect(prisma.paymentWebhookEvent.update).toHaveBeenCalledWith({
      where: { id: 'evt-1' },
      data: { processed: false, processed_at: NOW },
    });
  });

  it('pago sin external_reference: no busca en la base', async () => {
    mercadopago.getPayment.mockResolvedValue(
      mpPayment({ externalReference: null }),
    );

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'pago-desconocido',
    );
    expect(prisma.payment.findUnique).not.toHaveBeenCalled();
  });

  // Un reintento de MercadoPago llega 15 minutos o más después. Si conservara
  // el ts original y se rechazara por viejo, el turno cobrado no se confirmaría.
  it('una firma de hace horas (reintento) se procesa igual', async () => {
    const threeHoursAgo = String(Math.floor(NOW.getTime() / 1000) - 3 * 3600);

    await expect(
      service.handle(signed({}, threeHoursAgo), SECRET, NOW),
    ).resolves.toBe('turno-confirmado');
  });

  it('pago que MercadoPago no encuentra (404): 200 sin reintento, no un 5xx', async () => {
    mercadopago.getPayment.mockRejectedValue(
      new MercadoPagoApiError(404, HttpStatus.BAD_GATEWAY, 'no existe'),
    );

    await expect(service.handle(signed(), SECRET, NOW)).resolves.toBe(
      'pago-desconocido',
    );
    expect(prisma.paymentWebhookEvent.create).not.toHaveBeenCalled();
  });

  it('un error del proveedor que no es 404 se propaga para que reintente', async () => {
    mercadopago.getPayment.mockRejectedValue(
      new MercadoPagoApiError(500, HttpStatus.BAD_GATEWAY, 'caído'),
    );

    await expect(service.handle(signed(), SECRET, NOW)).rejects.toBeInstanceOf(
      MercadoPagoApiError,
    );
  });

  it('si la API de MercadoPago falla, propaga el error para que reintente', async () => {
    mercadopago.getPayment.mockRejectedValue(new Error('timeout'));

    await expect(service.handle(signed(), SECRET, NOW)).rejects.toThrow(
      'timeout',
    );
    expect(prisma.paymentWebhookEvent.create).not.toHaveBeenCalled();
  });

  describe('reconcileAppointment (pago sin webhook)', () => {
    const ROW_WITH_APPOINTMENT = {
      ...PAYMENT_ROW,
      model: 'CENTRALIZADO',
      appointment: { professional_id: 'pro-1' },
    };

    beforeEach(() => {
      prisma.payment.findUnique.mockResolvedValue(ROW_WITH_APPOINTMENT);
    });

    it('test_should_confirm_appointment_given_approved_payment_found_in_mercadopago', async () => {
      mercadopago.searchPayments.mockResolvedValue([
        mpPayment({ id: '999', status: 'rejected' }),
        mpPayment(),
      ]);

      await expect(
        service.reconcileAppointment(APPOINTMENT_ID, NOW),
      ).resolves.toBe('turno-confirmado');

      expect(mercadopago.searchPayments).toHaveBeenCalledWith(APPOINTMENT_ID);
      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-1', status: { in: ['PENDIENTE', 'RECHAZADO'] } },
        data: expect.objectContaining({
          status: 'APROBADO',
          mercadopago_payment_id: MP_PAYMENT_ID,
        }),
      });
      expect(prisma.appointment.updateMany).toHaveBeenCalledWith({
        where: { id: APPOINTMENT_ID, status: 'RESERVADO_SIN_PAGAR' },
        data: { status: 'CONFIRMADO', updated_at: NOW },
      });
    });

    it('test_should_do_nothing_given_no_approved_payment_yet', async () => {
      mercadopago.searchPayments.mockResolvedValue([
        mpPayment({ status: 'pending' }),
      ]);

      await expect(
        service.reconcileAppointment(APPOINTMENT_ID, NOW),
      ).resolves.toBeNull();
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('test_should_ignore_payment_of_other_appointment', async () => {
      mercadopago.searchPayments.mockResolvedValue([
        mpPayment({ externalReference: 'otro-turno' }),
      ]);

      await expect(
        service.reconcileAppointment(APPOINTMENT_ID, NOW),
      ).resolves.toBeNull();
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    });

    it('test_should_not_ask_mercadopago_given_payment_already_approved', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        ...ROW_WITH_APPOINTMENT,
        status: 'APROBADO',
      });

      await expect(
        service.reconcileAppointment(APPOINTMENT_ID, NOW),
      ).resolves.toBeNull();
      expect(mercadopago.searchPayments).not.toHaveBeenCalled();
    });

    it('test_should_search_with_professional_token_given_split_payment', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        ...ROW_WITH_APPOINTMENT,
        model: 'SPLIT',
      });
      accounts.getAccessToken.mockResolvedValue('token-pro');

      await service.reconcileAppointment(APPOINTMENT_ID, NOW);

      expect(accounts.getAccessToken).toHaveBeenCalledWith('pro-1', NOW);
      expect(mercadopago.searchPayments).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'token-pro',
      );
    });

    it('test_should_skip_split_payment_given_professional_without_token', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        ...ROW_WITH_APPOINTMENT,
        model: 'SPLIT',
      });

      await expect(
        service.reconcileAppointment(APPOINTMENT_ID, NOW),
      ).resolves.toBeNull();
      expect(mercadopago.searchPayments).not.toHaveBeenCalled();
    });

    it('test_should_ask_at_most_once_per_interval_per_appointment', async () => {
      await service.reconcileAppointment(APPOINTMENT_ID, NOW);
      await service.reconcileAppointment(
        APPOINTMENT_ID,
        new Date(NOW.getTime() + RECONCILE_INTERVAL_MS - 1),
      );
      expect(mercadopago.searchPayments).toHaveBeenCalledTimes(1);

      await service.reconcileAppointment(
        APPOINTMENT_ID,
        new Date(NOW.getTime() + RECONCILE_INTERVAL_MS),
      );
      expect(mercadopago.searchPayments).toHaveBeenCalledTimes(2);
    });

    it('test_should_not_throw_given_mercadopago_error', async () => {
      mercadopago.searchPayments.mockRejectedValue(new Error('timeout'));

      await expect(
        service.reconcileAppointment(APPOINTMENT_ID, NOW),
      ).resolves.toBeNull();
    });
  });
});
