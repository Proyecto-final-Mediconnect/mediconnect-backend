import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { PatientNoticesService } from '../notifications/patient-notices.service';
import type { PrismaService } from '../prisma/prisma.service';
import {
  LATE_REFUND_AUDIT_ACTION,
  MANUAL_REFUND_AUDIT_ACTION,
  ManualRefundsService,
} from './manual-refunds.service';
import {
  type MercadoPagoAccountService,
  NoPaymentAccountError,
} from './mercadopago-account.service';
import type { MercadoPagoService } from './mercadopago.service';

/**
 * ENG-261 — Reembolsos que MercadoPago no pudo devolver y que alguien de
 * MediConnect le devuelve al paciente por fuera.
 */

const ADMIN = '11111111-1111-4111-8111-111111111111';
const REFUND = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-13T15:00:00Z');

function refundRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REFUND,
    amount: new Prisma.Decimal('18000'),
    last_error: 'El profesional desvinculó su cuenta de MercadoPago.',
    processed_at: new Date('2026-12-12T10:00:00Z'),
    manual_returned_at: null,
    manual_return_note: null,
    mercadopago_refund_id: null,
    debt: { id: 'deuda-1' },
    payment: {
      model: 'SPLIT',
      mercadopago_payment_id: 'mp-pago-1',
      appointment: {
        id: 'turno-1',
        scheduled_at: new Date('2026-12-15T13:00:00Z'),
        patient: {
          profile_id: 'pac-1',
          first_name: 'Lucía',
          last_name: 'Pérez',
          phone: '+54 11 5555-0000',
          profile: { email: 'lucia@test.com' },
        },
        professional: {
          profile_id: 'pro-1',
          first_name: 'Ana',
          last_name: 'García',
          payment_account: { status: 'VINCULADA', access_token_enc: 'enc' },
        },
      },
    },
    ...overrides,
  };
}

/** La fila que lee `markReturned` para decidir. */
function checkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REFUND,
    status: 'RECHAZADO',
    amount: new Prisma.Decimal('18000'),
    reason: 'CANCELACION_PACIENTE',
    manual_returned_at: null,
    mercadopago_refund_id: null,
    payment: {
      id: 'pago-1',
      status: 'APROBADO',
      mercadopago_payment_id: 'mp-pago-1',
      appointment_id: 'turno-1',
    },
    ...overrides,
  };
}

const PENDING_WHERE = {
  status: 'RECHAZADO',
  manual_returned_at: null,
  OR: [
    { payment: { status: 'APROBADO' } },
    { reason: { startsWith: 'PAGO_DUPLICADO:' } },
  ],
};

describe('ManualRefundsService', () => {
  let service: ManualRefundsService;
  let prisma: {
    refund: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      updateMany: jest.Mock;
    };
    professionalDebt: { findUnique: jest.Mock; updateMany: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let mercadoPago: {
    getPayment: jest.Mock;
    getRefund: jest.Mock;
    listRefunds: jest.Mock;
  };
  let accounts: { tokenForPayment: jest.Mock };
  let notices: { refundUpdated: jest.Mock };

  beforeEach(() => {
    prisma = {
      refund: {
        findMany: jest.fn().mockResolvedValue([refundRow()]),
        findUnique: jest.fn().mockResolvedValue(checkRow()),
        findUniqueOrThrow: jest.fn().mockResolvedValue(
          refundRow({
            manual_returned_at: NOW,
            manual_return_note: 'Transferencia del 13/12, op. 123',
          }),
        ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      professionalDebt: {
        findUnique: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    };
    mercadoPago = {
      getPayment: jest.fn().mockResolvedValue({ status: 'approved' }),
      getRefund: jest
        .fn()
        .mockResolvedValue({ id: 'mp-ref-1', status: 'rejected' }),
      listRefunds: jest.fn().mockResolvedValue([]),
    };
    accounts = { tokenForPayment: jest.fn().mockResolvedValue('token-pro') };
    notices = { refundUpdated: jest.fn().mockResolvedValue(undefined) };
    service = new ManualRefundsService(
      prisma as unknown as PrismaService,
      mercadoPago as unknown as MercadoPagoService,
      accounts as unknown as MercadoPagoAccountService,
      notices as unknown as PatientNoticesService,
    );
  });

  async function expectNotMarked(error: unknown) {
    await expect(
      service.markReturned(ADMIN, REFUND, 'Transferencia', false, NOW),
    ).rejects.toBeInstanceOf(error as new () => Error);
    expect(prisma.auditLog.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ action: MANUAL_REFUND_AUDIT_ACTION }),
    });
    expect(notices.refundUpdated).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ returnedManually: true }),
      expect.anything(),
    );
  }

  it('test_should_list_only_rejected_not_returned_with_collected_payment', async () => {
    prisma.refund.findMany.mockResolvedValue([
      refundRow({ mercadopago_refund_id: 'mp-ref-1' }),
    ]);

    const list = await service.listPending();

    expect(prisma.refund.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: PENDING_WHERE }),
    );
    expect(list).toEqual([
      expect.objectContaining({
        id: REFUND,
        amount: 18000,
        paymentModel: 'SPLIT',
        patient: {
          id: 'pac-1',
          firstName: 'Lucía',
          lastName: 'Pérez',
          email: 'lucia@test.com',
          phone: '+54 11 5555-0000',
        },
        professional: { id: 'pro-1', firstName: 'Ana', lastName: 'García' },
        debtId: 'deuda-1',
        mercadopagoRefundId: 'mp-ref-1',
        manualCheck: null,
        returnedAt: null,
      }),
    ]);
  });

  it('test_should_ask_for_manual_check_given_professional_without_account', async () => {
    const sinCuenta = (mercadopagoRefundId: string | null) => {
      const row = refundRow({ mercadopago_refund_id: mercadopagoRefundId });
      row.payment.appointment.professional.payment_account = {
        status: 'REVOCADA',
        access_token_enc: 'enc',
      };
      return row;
    };
    prisma.refund.findMany.mockResolvedValue([
      sinCuenta(null),
      sinCuenta('mp-ref-1'),
    ]);

    const list = await service.listPending();

    expect(list.map((r) => r.manualCheck)).toEqual([
      'CONFIRMADO_CON_EL_PACIENTE',
      'VERIFICADO_EN_MERCADOPAGO',
    ]);
  });

  it('test_should_not_ask_for_manual_check_given_centralized_payment', async () => {
    const row = refundRow();
    row.payment.model = 'CENTRALIZADO';
    row.payment.appointment.professional.payment_account = null as never;
    prisma.refund.findMany.mockResolvedValue([row]);

    const [view] = await service.listPending();

    expect(view.manualCheck).toBeNull();
  });

  it('test_should_mark_returned_audit_and_notify_given_rejected_refund', async () => {
    const view = await service.markReturned(
      ADMIN,
      REFUND,
      'Transferencia del 13/12, op. 123',
      false,
      NOW,
    );

    expect(mercadoPago.listRefunds).toHaveBeenCalledWith(
      'mp-pago-1',
      'token-pro',
    );
    expect(mercadoPago.getPayment).toHaveBeenCalledWith(
      'mp-pago-1',
      'token-pro',
    );
    expect(prisma.refund.updateMany).toHaveBeenCalledWith({
      where: { id: REFUND, ...PENDING_WHERE },
      data: {
        manual_returned_at: NOW,
        manual_returned_by: ADMIN,
        manual_return_note: 'Transferencia del 13/12, op. 123',
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actor_id: ADMIN,
        action: MANUAL_REFUND_AUDIT_ACTION,
        resource_id: REFUND,
      }),
    });
    expect(notices.refundUpdated).toHaveBeenCalledWith(
      'turno-1',
      {
        refundId: REFUND,
        amount: 18000,
        status: 'PROCESADO',
        returnedManually: true,
      },
      NOW,
    );
    expect(view.returnedAt).toBe(NOW.toISOString());
  });

  it('test_should_conflict_given_no_account_and_patient_not_confirmed', async () => {
    accounts.tokenForPayment.mockRejectedValue(new NoPaymentAccountError());

    await expectNotMarked(ConflictException);
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_mark_returned_given_no_account_and_patient_confirmed', async () => {
    accounts.tokenForPayment.mockRejectedValue(new NoPaymentAccountError());

    await service.markReturned(ADMIN, REFUND, 'Transferencia', true, NOW);

    expect(mercadoPago.getPayment).not.toHaveBeenCalled();
    expect(prisma.refund.updateMany).toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          check: 'CONFIRMADO_CON_EL_PACIENTE',
        }),
      }),
    });
  });

  it('test_should_conflict_given_refund_requested_in_mp_and_no_account', async () => {
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({ mercadopago_refund_id: 'mp-ref-1' }),
    );
    accounts.tokenForPayment.mockRejectedValue(new NoPaymentAccountError());

    await expectNotMarked(ConflictException);
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_mark_returned_given_refund_requested_in_mp_verified_outside', async () => {
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({ mercadopago_refund_id: 'mp-ref-1' }),
    );
    accounts.tokenForPayment.mockRejectedValue(new NoPaymentAccountError());

    await service.markReturned(ADMIN, REFUND, 'Transferencia', true, NOW);

    expect(mercadoPago.listRefunds).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          check: 'VERIFICADO_EN_MERCADOPAGO',
        }),
      }),
    });
  });

  it('test_should_ignore_manual_check_given_mp_can_be_queried', async () => {
    mercadoPago.getPayment.mockResolvedValue({ status: 'charged_back' });

    await expect(
      service.markReturned(ADMIN, REFUND, 'Transferencia', true, NOW),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('test_should_conflict_given_refund_still_in_process_in_mp', async () => {
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({ mercadopago_refund_id: 'mp-ref-1' }),
    );
    mercadoPago.getRefund.mockResolvedValue({
      id: 'mp-ref-1',
      status: 'in_process',
    });

    await expectNotMarked(ConflictException);
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_conflict_given_unlinked_live_refund_of_same_amount_in_mp', async () => {
    mercadoPago.listRefunds.mockResolvedValue([
      { id: 'mp-ref-9', status: 'in_process', amount: 18000 },
    ]);
    prisma.refund.findMany.mockResolvedValue([]);

    await expectNotMarked(ConflictException);
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_sync_and_cancel_debt_given_refund_approved_late_in_mp', async () => {
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({ mercadopago_refund_id: 'mp-ref-1' }),
    );
    mercadoPago.getRefund.mockResolvedValue({
      id: 'mp-ref-1',
      status: 'approved',
    });
    prisma.professionalDebt.findUnique.mockResolvedValue({
      id: 'deuda-1',
      status: 'ABIERTA',
      amount: new Prisma.Decimal('16200'),
      balance: new Prisma.Decimal('10000'),
    });

    await expectNotMarked(ConflictException);

    expect(prisma.refund.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.refund.updateMany).toHaveBeenCalledWith({
      where: { id: REFUND, status: 'RECHAZADO', manual_returned_at: null },
      data: expect.objectContaining({ status: 'PROCESADO' }),
    });
    expect(prisma.professionalDebt.updateMany).toHaveBeenCalledWith({
      where: { id: 'deuda-1', status: 'ABIERTA' },
      data: { balance: 0, status: 'SALDADA', settled_at: NOW },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: LATE_REFUND_AUDIT_ACTION,
        metadata: expect.objectContaining({ debtRecovered: '6200' }),
      }),
    });
    expect(notices.refundUpdated).toHaveBeenCalledWith(
      'turno-1',
      { refundId: REFUND, amount: 18000, status: 'PROCESADO' },
      NOW,
    );
  });

  it('test_should_conflict_given_payment_charged_back_in_mp', async () => {
    mercadoPago.getPayment.mockResolvedValue({ status: 'charged_back' });

    await expectNotMarked(ConflictException);
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_conflict_without_calling_mp_given_payment_no_longer_collected', async () => {
    // Un estado que no es APROBADO (p. ej. un contracargo de ENG-260).
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({
        payment: { ...checkRow().payment, status: 'CONTRACARGO' },
      }),
    );

    await expectNotMarked(ConflictException);
    expect(accounts.tokenForPayment).not.toHaveBeenCalled();
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_check_duplicate_mp_payment_given_duplicate_refund', async () => {
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({
        reason: 'PAGO_DUPLICADO:mp-dup-7',
        payment: { ...checkRow().payment, status: 'REEMBOLSADO' },
      }),
    );

    await service.markReturned(ADMIN, REFUND, 'Transferencia', false, NOW);

    expect(mercadoPago.getPayment).toHaveBeenCalledWith(
      'mp-dup-7',
      'token-pro',
    );
  });

  it('test_should_be_unavailable_given_mp_fails', async () => {
    mercadoPago.getPayment.mockRejectedValue(new Error('timeout'));

    await expectNotMarked(ServiceUnavailableException);
    expect(prisma.refund.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_conflict_given_refund_not_rejected', async () => {
    prisma.refund.findUnique.mockResolvedValue(
      checkRow({ status: 'PROCESADO' }),
    );

    await expectNotMarked(ConflictException);
  });

  it('test_should_conflict_given_refund_already_returned', async () => {
    prisma.refund.updateMany.mockResolvedValue({ count: 0 });

    await expectNotMarked(ConflictException);
  });

  it('test_should_not_found_given_unknown_refund', async () => {
    prisma.refund.findUnique.mockResolvedValue(null);

    await expect(
      service.markReturned(ADMIN, REFUND, 'Transferencia', false, NOW),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
