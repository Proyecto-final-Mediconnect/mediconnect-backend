import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import {
  MANUAL_REFUND_AUDIT_ACTION,
  ManualRefundsService,
} from './manual-refunds.service';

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
    debt: { id: 'deuda-1' },
    payment: {
      model: 'SPLIT',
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
        },
      },
    },
    ...overrides,
  };
}

describe('ManualRefundsService', () => {
  let service: ManualRefundsService;
  let prisma: {
    refund: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      updateMany: jest.Mock;
    };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      refund: {
        findMany: jest.fn().mockResolvedValue([refundRow()]),
        findUnique: jest.fn().mockResolvedValue({
          status: 'RECHAZADO',
          amount: new Prisma.Decimal('18000'),
          manual_returned_at: null,
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(
          refundRow({
            manual_returned_at: NOW,
            manual_return_note: 'Transferencia del 13/12, op. 123',
          }),
        ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    };
    service = new ManualRefundsService(prisma as unknown as PrismaService);
  });

  it('test_should_list_only_rejected_and_not_returned_given_pending_refunds', async () => {
    const list = await service.listPending();

    expect(prisma.refund.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'RECHAZADO', manual_returned_at: null },
      }),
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
        returnedAt: null,
      }),
    ]);
  });

  it('test_should_mark_returned_and_audit_given_rejected_refund', async () => {
    const view = await service.markReturned(
      ADMIN,
      REFUND,
      'Transferencia del 13/12, op. 123',
      NOW,
    );

    expect(prisma.refund.updateMany).toHaveBeenCalledWith({
      where: { id: REFUND, status: 'RECHAZADO', manual_returned_at: null },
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
    expect(view.returnedAt).toBe(NOW.toISOString());
  });

  it('test_should_conflict_given_refund_not_rejected', async () => {
    prisma.refund.findUnique.mockResolvedValue({
      status: 'PROCESADO',
      amount: new Prisma.Decimal('18000'),
      manual_returned_at: null,
    });

    await expect(
      service.markReturned(ADMIN, REFUND, 'Transferencia', NOW),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('test_should_conflict_given_refund_already_returned', async () => {
    prisma.refund.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.markReturned(ADMIN, REFUND, 'Transferencia', NOW),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('test_should_not_found_given_unknown_refund', async () => {
    prisma.refund.findUnique.mockResolvedValue(null);

    await expect(
      service.markReturned(ADMIN, REFUND, 'Transferencia', NOW),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
