import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { AppointmentPaymentService } from '../payments/appointment-payment.service';
import { CancellationRefundService } from '../payments/cancellation-refund.service';
import { UnpaidReleaseService } from './unpaid-release.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { PatientNoticesService } from '../notifications/patient-notices.service';
import { CancellationPolicyService } from '../professionals/cancellation-policy.service';
import { Prisma } from '../../generated/prisma/client';
import { CommissionService } from '../commission/commission.service';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import { toInstant } from '../common/time/argentina-time';
import {
  AppointmentsService,
  BOOKING_HORIZON_DAYS,
} from './appointments.service';

const PATIENT_ID = '11111111-1111-4111-8111-111111111111';
const PRO_ID = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'access-token';

/** Lunes 17/08/2026. Todos los casos se paran en las 08:00 de ese día. */
const MONDAY = '2026-08-17';
const NOW = new Date('2026-08-17T11:00:00Z'); // 08:00 en Argentina

/** Franja de lunes 09:00-11:00 con turnos de 30, tal como la guarda ENG-53. */
const RULE_ROW = {
  weekday: 1,
  start_time: new Date('1970-01-01T09:00:00Z'),
  end_time: new Date('1970-01-01T11:00:00Z'),
  slot_duration_minutes: 30,
};

const PRO_ROW = {
  profile_id: PRO_ID,
  first_name: 'Ana',
  last_name: 'Médica',
  consultation_price: 15000,
  currency: 'ARS',
};

const INSERTED_ROW = {
  id: '33333333-3333-4333-8333-333333333333',
  patient_id: PATIENT_ID,
  professional_id: PRO_ID,
  scheduled_at: '2026-08-17T13:00:00.000Z', // 10:00 local
  duration_minutes: 30,
  price: '15000.00',
  status: 'RESERVADO_SIN_PAGAR',
};

/**
 * Lo que devuelve `prisma.appointment.update` al cancelar. Ojo con las formas:
 * Prisma entrega `scheduled_at` como `Date` y `price` como `Decimal`, no como los
 * strings que manda PostgREST. `cancel` tiene que convertirlos, y este mock es lo
 * que verifica que lo haga.
 */
const CANCELLED_PRISMA_ROW = {
  ...INSERTED_ROW,
  scheduled_at: new Date(INSERTED_ROW.scheduled_at),
  price: { toString: () => '15000.00' },
  status: 'CANCELADO',
  created_at: new Date('2026-08-01T12:00:00.000Z'),
  cancelled_at: new Date('2026-08-02T15:30:00.000Z'),
};

/** Lo que devuelve `prisma.appointment.create` al reservar (ENG-175). */
const CREATED_PRISMA_ROW = {
  ...CANCELLED_PRISMA_ROW,
  status: 'RESERVADO_SIN_PAGAR',
};

describe('AppointmentsService', () => {
  let service: AppointmentsService;
  let payments: { expireCheckout: jest.Mock };
  let unpaidRelease: { releaseExpired: jest.Mock };
  let inApp: { notifyProfessional: jest.Mock };
  let policies: { policyFor: jest.Mock };
  let refunds: { refundCancellation: jest.Mock; quote: jest.Mock };
  let notices: { patientCancelled: jest.Mock };
  let commission: { freezeForBooking: jest.Mock };
  let prisma: {
    professional: { findFirst: jest.Mock; findMany: jest.Mock };
    patient: { findMany: jest.Mock };
    refund: { findMany: jest.Mock };
    payment: { findMany: jest.Mock };
    cancellationPolicy: { findMany: jest.Mock };
    scheduleRule: { findMany: jest.Mock };
    scheduleBlock: { findMany: jest.Mock };
    appointment: { findMany: jest.Mock; update: jest.Mock; create: jest.Mock };
    consultation: { updateMany: jest.Mock };
    videoSession: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };
  /** Cola de respuestas del cliente PostgREST mockeado, en orden de consumo. */
  let results: { data: unknown; error: unknown }[];

  /** Cliente Supabase encadenable: cada método devuelve el mismo builder y el
   *  `await` consume la próxima respuesta de la cola. */
  function makeSupabaseMock() {
    const builder: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (value: unknown) => void) =>
              resolve(results.shift() ?? { data: null, error: null });
          }
          return () => builder;
        },
      },
    );
    return {
      getClient: () => ({ from: () => builder }),
      getClientForToken: () => ({ from: () => builder }),
    } as unknown as SupabaseService;
  }

  beforeEach(() => {
    results = [];
    prisma = {
      professional: {
        findFirst: jest.fn().mockResolvedValue(PRO_ROW),
        findMany: jest.fn().mockResolvedValue([PRO_ROW]),
      },
      patient: {
        findMany: jest.fn().mockResolvedValue([
          {
            profile_id: PATIENT_ID,
            first_name: 'Juan',
            last_name: 'Paciente',
          },
        ]),
      },
      refund: { findMany: jest.fn().mockResolvedValue([]) },
      cancellationPolicy: { findMany: jest.fn().mockResolvedValue([]) },
      scheduleRule: { findMany: jest.fn().mockResolvedValue([RULE_ROW]) },
      scheduleBlock: { findMany: jest.fn().mockResolvedValue([]) },
      payment: { findMany: jest.fn().mockResolvedValue([]) },
      appointment: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue(CANCELLED_PRISMA_ROW),
        create: jest.fn().mockResolvedValue(CREATED_PRISMA_ROW),
      },
      // ENG-227: reprogramar reinicia la sala en la misma transacción.
      consultation: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      videoSession: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
      cb(prisma),
    );

    payments = { expireCheckout: jest.fn().mockResolvedValue(undefined) };
    unpaidRelease = { releaseExpired: jest.fn().mockResolvedValue([]) };
    inApp = { notifyProfessional: jest.fn().mockResolvedValue(undefined) };
    // El default de ENG-67: 24 h → 100 %, 6 h → 50 %, menos → 0 %.
    policies = {
      policyFor: jest.fn().mockResolvedValue({
        hoursFullRefund: 24,
        hoursPartialRefund: 6,
        partialRefundPercent: 50,
      }),
    };
    notices = { patientCancelled: jest.fn().mockResolvedValue(undefined) };
    commission = {
      freezeForBooking: jest.fn().mockResolvedValue({
        commission_percent: new Prisma.Decimal(10),
        is_first_consultation: true,
      }),
    };
    refunds = {
      refundCancellation: jest.fn().mockResolvedValue({
        percent: 100,
        amount: 15000,
        status: 'PROCESADO',
      }),
      quote: jest
        .fn()
        .mockResolvedValue({ percent: 50, amount: 7500, status: null }),
    };
    service = new AppointmentsService(
      prisma as unknown as PrismaService,
      makeSupabaseMock(),
      payments as unknown as AppointmentPaymentService,
      unpaidRelease as unknown as UnpaidReleaseService,
      inApp as unknown as InAppNotificationsService,
      policies as unknown as CancellationPolicyService,
      refunds as unknown as CancellationRefundService,
      notices as unknown as PatientNoticesService,
      commission as unknown as CommissionService,
    );
  });

  /** Respuestas de un `book` que llega hasta el insert sin tropezar. */
  const PATIENT_EXISTS = { data: { profile_id: PATIENT_ID }, error: null };
  const NO_COLLISION = { data: [], error: null };

  describe('getAvailability', () => {
    it('devuelve la grilla del profesional con sus horarios', async () => {
      const view = await service.getAvailability(
        PRO_ID,
        { from: MONDAY, to: MONDAY },
        NOW,
      );

      expect(view.professional).toEqual({
        id: PRO_ID,
        firstName: 'Ana',
        lastName: 'Médica',
        consultationPrice: 15000,
        currency: 'ARS',
      });
      expect(view.days).toHaveLength(1);
      expect(view.days[0].slots.map((s) => s.startTime)).toEqual([
        '09:00',
        '09:30',
        '10:00',
        '10:30',
      ]);
    });

    it('marca ocupados los horarios que ya tienen turno', async () => {
      prisma.appointment.findMany.mockResolvedValue([
        { scheduled_at: toInstant(MONDAY, '09:30'), duration_minutes: 30 },
      ]);

      const view = await service.getAvailability(
        PRO_ID,
        { from: MONDAY, to: MONDAY },
        NOW,
      );

      expect(view.days[0].slots[1]).toMatchObject({
        startTime: '09:30',
        status: 'BOOKED',
      });
    });

    it('solo cuenta como ocupados los confirmados y las retenciones vigentes', async () => {
      // Un turno cancelado o liberado no bloquea el horario: se tiene que poder
      // revender. Una retención sin pagar de más de 15 minutos tampoco, aunque
      // el job de ENG-101 todavía no la haya pasado a LIBERADO.
      await service.getAvailability(PRO_ID, { from: MONDAY, to: MONDAY }, NOW);

      const where = prisma.appointment.findMany.mock.calls[0][0].where as {
        OR: unknown[];
      };
      expect(where.OR).toEqual([
        { status: 'CONFIRMADO' },
        {
          status: 'RESERVADO_SIN_PAGAR',
          created_at: { gt: new Date(NOW.getTime() - 15 * 60 * 1000) },
        },
      ]);
    });

    it('un profesional sin validar no existe para el paciente', async () => {
      prisma.professional.findFirst.mockResolvedValue(null);

      await expect(
        service.getAvailability(PRO_ID, { from: MONDAY, to: MONDAY }, NOW),
      ).rejects.toBeInstanceOf(NotFoundException);

      // Mismo 404 que "no existe": con mensajes distintos se podría averiguar
      // qué profesionales están pendientes de validación probando UUIDs.
      const where = prisma.professional.findFirst.mock.calls[0][0].where as {
        status: string;
        debts: unknown;
      };
      expect(where.status).toBe('VALIDADO');
      // ENG-210 (ADR-019 §5): con una deuda vencida tampoco se lo reserva.
      expect(where.debts).toEqual({
        none: { status: 'ABIERTA', delist_at: { lte: expect.any(Date) } },
      });
    });

    it('test_should_not_book_professional_without_payment_account_given_split_enabled', async () => {
      // ENG-210: con split, sin cuenta de MercadoPago no se lo puede reservar.
      prisma.professional.findFirst.mockResolvedValue(null);
      process.env.PAYMENTS_SPLIT_ENABLED = 'true';
      try {
        await expect(
          service.getAvailability(PRO_ID, { from: MONDAY, to: MONDAY }, NOW),
        ).rejects.toBeInstanceOf(NotFoundException);
      } finally {
        delete process.env.PAYMENTS_SPLIT_ENABLED;
      }

      expect(
        prisma.professional.findFirst.mock.calls[0][0].where,
      ).toMatchObject({
        payment_account: { is: { status: { in: ['VINCULADA', 'ERROR'] } } },
      });
    });

    it('rechaza el rango invertido', async () => {
      await expect(
        service.getAvailability(
          PRO_ID,
          { from: '2026-08-20', to: MONDAY },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rechaza un rango más largo que el tope por consulta', async () => {
      // El tope acompaña al horizonte (60 + 2). Se pide desde antes de hoy para
      // pasarse de largo sin chocar primero contra el horizonte.
      await expect(
        service.getAvailability(
          PRO_ID,
          { from: '2026-08-01', to: '2026-10-15' },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('acepta el horizonte completo en una sola consulta', async () => {
      // La pantalla de reserva pide los 60 días de una vez y pagina en el
      // cliente. Si el tope por consulta bajara del horizonte, eso sería un 400.
      const view = await service.getAvailability(
        PRO_ID,
        { from: '2026-08-17', to: '2026-10-15' },
        NOW,
      );

      expect(view.days).toHaveLength(BOOKING_HORIZON_DAYS);
    });

    it('rechaza pedir más allá del horizonte', async () => {
      // Hoy + 60 días ya está fuera: el horizonte incluye hoy, así que el último
      // día publicado es 2026-10-15.
      await expect(
        service.getAvailability(
          PRO_ID,
          { from: '2026-10-14', to: '2026-10-16' },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('acepta un "desde" en el pasado y marca esos horarios como pasados', async () => {
      // La pantalla pide semanas completas de lunes a domingo, y la semana en
      // curso empieza antes que hoy.
      const view = await service.getAvailability(
        PRO_ID,
        { from: '2026-08-10', to: MONDAY },
        NOW,
      );

      expect(view.days).toHaveLength(8);
      const pastMonday = view.days[0];
      expect(pastMonday.slots.every((s) => s.status === 'PAST')).toBe(true);
    });
  });

  describe('book', () => {
    const VALID = { professionalId: PRO_ID, date: MONDAY, startTime: '10:00' };

    it('reserva el turno y devuelve la vista con la hora local', async () => {
      results = [PATIENT_EXISTS, NO_COLLISION];

      const view = await service.book(TOKEN, PATIENT_ID, VALID, NOW);

      expect(view).toMatchObject({
        id: INSERTED_ROW.id,
        date: MONDAY,
        startTime: '10:00',
        durationMinutes: 30,
        price: 15000,
        currency: 'ARS',
        status: 'RESERVADO_SIN_PAGAR',
      });
      expect(view.professional).toEqual({
        id: PRO_ID,
        firstName: 'Ana',
        lastName: 'Médica',
      });
    });

    it('antes de validar el horario libera las retenciones vencidas del profesional y del paciente', async () => {
      // La disponibilidad ya no cuenta una retención vencida, pero el índice
      // único de la base sí: sin liberarla antes, el insert daría 409.
      results = [PATIENT_EXISTS, NO_COLLISION];

      await service.book(TOKEN, PATIENT_ID, VALID, NOW);

      expect(unpaidRelease.releaseExpired).toHaveBeenCalledWith(NOW, {
        professionalId: PRO_ID,
        patientId: PATIENT_ID,
      });
      expect(
        unpaidRelease.releaseExpired.mock.invocationCallOrder[0],
      ).toBeLessThan(prisma.appointment.findMany.mock.invocationCallOrder[0]);
    });

    it('el servidor decide precio, duración, paciente y estado', async () => {
      results = [PATIENT_EXISTS, NO_COLLISION];

      await service.book(TOKEN, PATIENT_ID, VALID, NOW);

      const { data } = prisma.appointment.create.mock.calls[0][0];
      expect(data).toEqual({
        patient_id: PATIENT_ID,
        professional_id: PRO_ID,
        // 10:00 en Argentina = 13:00 UTC.
        scheduled_at: new Date('2026-08-17T13:00:00.000Z'),
        duration_minutes: 30,
        price: 15000,
        // ENG-210: la comisión se congela al reservar.
        commission_percent: new Prisma.Decimal(10),
        is_first_consultation: true,
      });
      expect(commission.freezeForBooking).toHaveBeenCalledWith(
        PATIENT_ID,
        PRO_ID,
      );
      // `status` no se manda: lo pone el DEFAULT de la columna. Si apareciera acá,
      // sería el primer paso hacia aceptarlo del cliente.
      expect(data).not.toHaveProperty('status');
    });

    it('rechaza un horario que no está en la agenda', async () => {
      await expect(
        service.book(TOKEN, PATIENT_ID, { ...VALID, startTime: '10:15' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('rechaza un horario ya pasado', async () => {
      // Son las 08:00 locales; las 09:00 del día anterior ya pasaron.
      await expect(
        service.book(
          TOKEN,
          PATIENT_ID,
          { ...VALID, date: '2026-08-10', startTime: '09:00' },
          NOW,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rechaza un horario más allá del horizonte', async () => {
      // Último día publicado: 2026-10-15 (hoy + 59). El 16 ya está afuera.
      await expect(
        service.book(TOKEN, PATIENT_ID, { ...VALID, date: '2026-10-16' }, NOW),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rechaza un horario bloqueado por el profesional', async () => {
      prisma.scheduleBlock.findMany.mockResolvedValue([
        {
          block_date: new Date(`${MONDAY}T00:00:00Z`),
          start_time: null,
          end_time: null,
        },
      ]);

      await expect(
        service.book(TOKEN, PATIENT_ID, VALID, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rechaza un horario que ya tiene turno', async () => {
      prisma.appointment.findMany.mockResolvedValue([
        { scheduled_at: toInstant(MONDAY, '10:00'), duration_minutes: 30 },
      ]);

      await expect(
        service.book(TOKEN, PATIENT_ID, VALID, NOW),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('no deja reservar si el profesional no publicó precio', async () => {
      // `appointments.price` es NOT NULL: el precio se congela en el turno.
      prisma.professional.findFirst.mockResolvedValue({
        ...PRO_ROW,
        consultation_price: null,
      });

      await expect(service.book(TOKEN, PATIENT_ID, VALID, NOW)).rejects.toThrow(
        /precio de consulta/i,
      );
    });

    it('pide completar el perfil de paciente antes de reservar', async () => {
      // La fila de `patients` no existe hasta ENG-47, y patient_id es FK contra
      // ella: sin este chequeo el INSERT fallaría con un 23503 crudo.
      results = [{ data: null, error: null }];

      await expect(service.book(TOKEN, PATIENT_ID, VALID, NOW)).rejects.toThrow(
        /completá tu perfil/i,
      );
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('no deja reservar dos turnos superpuestos al mismo paciente', async () => {
      results = [
        PATIENT_EXISTS,
        {
          data: [
            {
              scheduled_at: '2026-08-17T13:15:00.000Z', // 10:15 local
              duration_minutes: 30,
            },
          ],
          error: null,
        },
      ];

      await expect(service.book(TOKEN, PATIENT_ID, VALID, NOW)).rejects.toThrow(
        /se superpone/i,
      );
      expect(prisma.appointment.create).not.toHaveBeenCalled();
    });

    it('un turno propio contiguo no se considera superpuesto', async () => {
      results = [
        PATIENT_EXISTS,
        {
          data: [
            {
              scheduled_at: '2026-08-17T12:30:00.000Z', // 09:30 local, termina 10:00
              duration_minutes: 30,
            },
          ],
          error: null,
        },
      ];

      await expect(
        service.book(TOKEN, PATIENT_ID, VALID, NOW),
      ).resolves.toMatchObject({ startTime: '10:00' });
    });

    it('traduce la unique de la base a un 409 entendible', async () => {
      // La carrera real: dos pacientes confirman el mismo horario a la vez y los
      // dos pasan la validación previa. El árbitro es el índice parcial.
      results = [PATIENT_EXISTS, NO_COLLISION];
      prisma.appointment.create.mockRejectedValue({ code: 'P2002' });

      await expect(service.book(TOKEN, PATIENT_ID, VALID, NOW)).rejects.toThrow(
        /acaba de reservar otra persona/i,
      );
    });

    it('cualquier otro error de la base sale como 500 genérico', async () => {
      results = [PATIENT_EXISTS, NO_COLLISION];
      prisma.appointment.create.mockRejectedValue(new Error('connection lost'));

      await expect(
        service.book(TOKEN, PATIENT_ID, VALID, NOW),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
    });

    it('el horizonte configurado son dos meses', () => {
      expect(BOOKING_HORIZON_DAYS).toBe(60);
    });
  });

  describe('listMine', () => {
    // ENG-212 (ADR-019): cuánto le queda al profesional de cada turno.
    describe('desglose para el profesional', () => {
      const CON_COMISION = {
        ...INSERTED_ROW,
        status: 'CONFIRMADO',
        commission_percent: '10.00',
        is_first_consultation: true,
      };

      it('test_should_show_commission_and_net_given_professional_and_credited_payment', async () => {
        results = [{ data: [CON_COMISION], error: null }];
        prisma.payment.findMany.mockResolvedValue([
          {
            appointment_id: INSERTED_ROW.id,
            status: 'APROBADO',
            commission_percent: new Prisma.Decimal(10),
            mercadopago_fee: new Prisma.Decimal('980.55'),
            debt_recovered_amount: new Prisma.Decimal(500),
          },
        ]);

        const [view] = await service.listMine(TOKEN, PRO_ID);

        expect(view.earnings).toEqual({
          commissionPercent: 10,
          isFirstConsultation: true,
          commission: 1500,
          netBeforeMercadoPago: 13500,
          mercadopagoFee: 980.55,
          debtRecovered: 500,
          // 15000 − 1500 − 980,55 − 500
          net: 12019.45,
        });
      });

      it('test_should_leave_net_null_given_payment_not_credited_yet', async () => {
        results = [{ data: [CON_COMISION], error: null }];
        prisma.payment.findMany.mockResolvedValue([
          {
            appointment_id: INSERTED_ROW.id,
            status: 'PENDIENTE',
            // Bajó a 5 % al ir a pagar: manda el del pago.
            commission_percent: new Prisma.Decimal(5),
            mercadopago_fee: null,
            // Planificado, todavía no descontado.
            debt_recovered_amount: new Prisma.Decimal(7500),
          },
        ]);

        const [view] = await service.listMine(TOKEN, PRO_ID);

        expect(view.earnings).toMatchObject({
          commissionPercent: 5,
          commission: 750,
          netBeforeMercadoPago: 14250,
          mercadopagoFee: null,
          debtRecovered: 0,
          net: null,
        });
      });

      it('test_should_hide_breakdown_given_patient_viewer', async () => {
        results = [{ data: [CON_COMISION], error: null }];

        const [view] = await service.listMine(TOKEN, PATIENT_ID);

        expect(view.earnings).toBeNull();
        expect(prisma.payment.findMany).not.toHaveBeenCalled();
      });

      it('test_should_hide_breakdown_given_appointment_before_commission', async () => {
        results = [
          { data: [{ ...INSERTED_ROW, status: 'CONFIRMADO' }], error: null },
        ];

        const [view] = await service.listMine(TOKEN, PRO_ID);

        expect(view.earnings).toBeNull();
      });
    });

    // ENG-229: los plazos vienen calculados, así web y mobile no repiten reglas.
    describe('plazos del turno', () => {
      it('uno sin pagar trae hasta cuándo pagarlo, la sala y el cierre manual', async () => {
        results = [
          {
            data: [{ ...INSERTED_ROW, created_at: '2026-08-17T10:00:00.000Z' }],
            error: null,
          },
        ];

        const [view] = await service.listMine(TOKEN, PATIENT_ID);

        expect(view).toMatchObject({
          paymentDueAt: '2026-08-17T10:15:00.000Z',
          joinOpensAt: '2026-08-17T12:50:00.000Z',
          // 13:00 + 30 min de turno + 15 de tolerancia.
          joinClosesAt: '2026-08-17T13:45:00.000Z',
          manualCloseUntil: '2026-08-18T13:30:00.000Z',
          fullRefundUntil: null,
        });
      });

      it('uno confirmado no tiene plazo de pago y trae la devolución total con su política congelada', async () => {
        results = [
          {
            data: [
              {
                ...INSERTED_ROW,
                status: 'CONFIRMADO',
                created_at: '2026-08-17T10:00:00.000Z',
                policy_hours_full_refund: 20,
                policy_hours_partial_refund: 12,
                policy_partial_refund_percent: 50,
              },
            ],
            error: null,
          },
        ];

        const [view] = await service.listMine(TOKEN, PATIENT_ID);

        expect(view.paymentDueAt).toBeNull();
        expect(view.fullRefundUntil).toBe('2026-08-16T17:00:00.000Z');
        expect(prisma.cancellationPolicy.findMany).not.toHaveBeenCalled();
      });

      it('uno confirmado de antes de ENG-65 usa la política vigente del profesional', async () => {
        results = [
          { data: [{ ...INSERTED_ROW, status: 'CONFIRMADO' }], error: null },
        ];
        prisma.cancellationPolicy.findMany.mockResolvedValue([
          {
            professional_id: PRO_ID,
            hours_full_refund: 12,
            hours_partial_refund: 6,
            partial_refund_percent: 50,
          },
        ]);

        const [view] = await service.listMine(TOKEN, PATIENT_ID);

        expect(view.fullRefundUntil).toBe('2026-08-17T01:00:00.000Z');
        expect(prisma.cancellationPolicy.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { professional_id: { in: [PRO_ID] } },
          }),
        );
      });

      it('sin política propia ni congelada, la del default (24 h)', async () => {
        results = [
          { data: [{ ...INSERTED_ROW, status: 'CONFIRMADO' }], error: null },
        ];

        const [view] = await service.listMine(TOKEN, PATIENT_ID);

        expect(view.fullRefundUntil).toBe('2026-08-16T13:00:00.000Z');
      });
    });

    it('devuelve los turnos con los nombres resueltos', async () => {
      results = [{ data: [INSERTED_ROW], error: null }];

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view).toMatchObject({
        id: INSERTED_ROW.id,
        date: MONDAY,
        startTime: '10:00',
        price: 15000,
      });
      expect(view.professional?.lastName).toBe('Médica');
      expect(view.patient?.lastName).toBe('Paciente');
    });

    // ENG-174: al volver a un turno cancelado se ve en qué quedó el reembolso.
    it('un turno cancelado trae los reembolsos sumados, con el estado que falta resolver', async () => {
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CANCELADO' }], error: null },
      ];
      prisma.refund.findMany.mockResolvedValue([
        {
          amount: { toString: () => '7500.00' },
          status: 'PROCESADO',
          payment: { appointment_id: INSERTED_ROW.id },
        },
        {
          amount: { toString: () => '7500.00' },
          status: 'PENDIENTE',
          payment: { appointment_id: INSERTED_ROW.id },
        },
      ]);

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view.refundState).toEqual({
        amount: 15000,
        status: 'PENDIENTE',
        returnedManually: false,
        processedAt: null,
      });
      expect(prisma.refund.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { payment: { appointment_id: { in: [INSERTED_ROW.id] } } },
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        }),
      );
    });

    it('test_should_show_refund_as_processed_given_rejected_refund_returned_manually', async () => {
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CANCELADO' }], error: null },
      ];
      prisma.refund.findMany.mockResolvedValue([
        {
          amount: { toString: () => '15000.00' },
          status: 'RECHAZADO',
          manual_returned_at: new Date('2026-12-13T15:00:00Z'),
          payment: { appointment_id: INSERTED_ROW.id },
        },
      ]);

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view.refundState).toEqual({
        amount: 15000,
        status: 'PROCESADO',
        returnedManually: true,
        // ENG-304: la fecha de la devolución manual.
        processedAt: '2026-12-13T15:00:00.000Z',
      });
    });

    it('el profesional no recibe el reembolso del paciente ni lo consulta', async () => {
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CANCELADO' }], error: null },
      ];

      const [view] = await service.listMine(
        TOKEN,
        INSERTED_ROW.professional_id,
      );

      expect(view.refundState).toBeNull();
      expect(prisma.refund.findMany).not.toHaveBeenCalled();
    });

    it('un reembolso rechazado no suma al monto devuelto', async () => {
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CANCELADO' }], error: null },
      ];
      prisma.refund.findMany.mockResolvedValue([
        {
          amount: { toString: () => '5000.00' },
          status: 'RECHAZADO',
          payment: { appointment_id: INSERTED_ROW.id },
        },
        {
          amount: { toString: () => '7500.00' },
          status: 'PROCESADO',
          payment: { appointment_id: INSERTED_ROW.id },
        },
      ]);

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view.refundState).toEqual({
        amount: 7500,
        status: 'RECHAZADO',
        returnedManually: false,
        processedAt: null,
      });
    });

    it('test_should_date_refund_given_processed_refunds', async () => {
      // ENG-304: la app fecha «Te devolvimos» con el último reembolso devuelto.
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CANCELADO' }], error: null },
      ];
      prisma.refund.findMany.mockResolvedValue([
        {
          amount: { toString: () => '5000.00' },
          status: 'PROCESADO',
          processed_at: new Date('2026-12-14T10:00:00Z'),
          payment: { appointment_id: INSERTED_ROW.id },
        },
        {
          amount: { toString: () => '5000.00' },
          status: 'PROCESADO',
          processed_at: new Date('2026-12-12T10:00:00Z'),
          payment: { appointment_id: INSERTED_ROW.id },
        },
      ]);

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view.refundState).toEqual({
        amount: 10000,
        status: 'PROCESADO',
        returnedManually: false,
        processedAt: '2026-12-14T10:00:00.000Z',
      });
    });

    it('un turno cancelado sin reembolso trae refundState null', async () => {
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CANCELADO' }], error: null },
      ];

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view.refundState).toBeNull();
    });

    // Un confirmado con un segundo pago devuelto (ENG-144) sigue pago.
    it('un turno que no se cayó no busca reembolsos', async () => {
      results = [
        { data: [{ ...INSERTED_ROW, status: 'CONFIRMADO' }], error: null },
      ];

      const [view] = await service.listMine(TOKEN, PATIENT_ID);

      expect(view.refundState).toBeNull();
      expect(prisma.refund.findMany).not.toHaveBeenCalled();
    });

    it('sin turnos no consulta nombres', async () => {
      results = [{ data: [], error: null }];

      await expect(service.listMine(TOKEN, PATIENT_ID)).resolves.toEqual([]);
      expect(prisma.professional.findMany).not.toHaveBeenCalled();
    });

    it('un fallo de la base sale como 500', async () => {
      results = [{ data: null, error: { code: '42501' } }];

      await expect(service.listMine(TOKEN, PATIENT_ID)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
    });
  });

  describe('reschedule (ENG-66)', () => {
    const APPOINTMENT_ID = INSERTED_ROW.id;
    /** El lunes que viene: 7 días después de NOW, misma franja de 09:00 a 11:00. */
    const NEXT_MONDAY = '2026-08-24';

    /** Reserva sin pagar de hoy a las 10:00, hecha hace 10 minutos. */
    const UNPAID = {
      ...INSERTED_ROW,
      rescheduled_at: null,
      created_at: '2026-08-17T10:50:00.000Z',
    };
    /** Turno pagado del lunes que viene a las 10:00: faltan 7 días. */
    const PAID = {
      ...UNPAID,
      scheduled_at: '2026-08-24T13:00:00.000Z',
      status: 'CONFIRMADO',
    };

    const read = (row: unknown) => ({ data: row, error: null });
    const updatedTo = (
      row: typeof UNPAID,
      date: string,
      startTime: string,
    ) => ({
      ...row,
      scheduled_at: toInstant(date, startTime),
      price: { toString: () => '15000.00' },
      rescheduled_at: NOW,
    });

    const reschedule = (date: string, startTime: string, userId = PATIENT_ID) =>
      service.reschedule(
        TOKEN,
        userId,
        APPOINTMENT_ID,
        { date, startTime },
        NOW,
      );

    it('mueve una reserva sin pagar a otro horario y lo marca reprogramado', async () => {
      results = [read(UNPAID), NO_COLLISION];
      prisma.appointment.update.mockResolvedValue(
        updatedTo(UNPAID, MONDAY, '09:30'),
      );

      const view = await reschedule(MONDAY, '09:30');

      expect(view).toMatchObject({
        id: APPOINTMENT_ID,
        startTime: '09:30',
        status: 'RESERVADO_SIN_PAGAR',
        rescheduledAt: NOW.toISOString(),
      });
      expect(prisma.appointment.update).toHaveBeenCalledWith({
        where: {
          id: APPOINTMENT_ID,
          patient_id: PATIENT_ID,
          status: 'RESERVADO_SIN_PAGAR',
          scheduled_at: new Date(UNPAID.scheduled_at),
          rescheduled_at: null,
        },
        data: {
          scheduled_at: toInstant(MONDAY, '09:30'),
          duration_minutes: 30,
          rescheduled_at: NOW,
          updated_at: NOW,
        },
      });
      // De una reserva sin pagar el profesional todavía no se enteró.
      expect(inApp.notifyProfessional).not.toHaveBeenCalled();
      // ENG-227: el horario nuevo no hereda la sala ni las entradas del viejo.
      expect(prisma.videoSession.updateMany).toHaveBeenCalledWith({
        where: { consultation: { appointment_id: { in: [APPOINTMENT_ID] } } },
        data: expect.objectContaining({
          daily_room_name: null,
          daily_room_url: null,
          daily_room_expires_at: null,
        }),
      });
      expect(prisma.consultation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ professional_joined_at: null }),
        }),
      );
    });

    it('si otro lo movió en el medio no reinicia la sala de nadie', async () => {
      results = [read(UNPAID), NO_COLLISION];
      prisma.appointment.update.mockRejectedValue({ code: 'P2025' });

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(
        'El turno cambió mientras lo reprogramabas',
      );
      expect(prisma.videoSession.updateMany).not.toHaveBeenCalled();
    });

    it('un turno pagado se reprograma con anticipación y el profesional se entera', async () => {
      results = [read(PAID), NO_COLLISION];
      prisma.appointment.update.mockResolvedValue(
        updatedTo(PAID, NEXT_MONDAY, '09:30'),
      );

      const view = await reschedule(NEXT_MONDAY, '09:30');

      expect(view).toMatchObject({ status: 'CONFIRMADO', startTime: '09:30' });
      expect(policies.policyFor).toHaveBeenCalledWith(PRO_ID);
      expect(inApp.notifyProfessional).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'TURNO_REPROGRAMADO',
        NOW,
        { previousScheduledAt: PAID.scheduled_at },
        { replace: false },
      );
    });

    describe('desde A_REPROGRAMAR (ENG-203, ADR-018 caso 1)', () => {
      /** El profesional canceló el turno de dentro de 7 días; plazo en 2 días. */
      const A_REPROGRAMAR = {
        ...PAID,
        status: 'A_REPROGRAMAR',
        cancelled_by: 'PROFESIONAL',
        cancellation_reason: 'Congreso',
        reprogram_deadline: '2026-08-19T11:00:00.000Z',
      };
      const reprogramado = {
        ...updatedTo(PAID, NEXT_MONDAY, '09:30'),
        status: 'CONFIRMADO',
        rescheduled_at: null,
        cancelled_by: 'PROFESIONAL',
        cancellation_reason: 'Congreso',
        reprogram_deadline: null,
      };

      it('vuelve a CONFIRMADO sin consumir la reprogramación ni mirar la política', async () => {
        results = [read(A_REPROGRAMAR), NO_COLLISION];
        prisma.appointment.update.mockResolvedValue(reprogramado);

        const view = await reschedule(NEXT_MONDAY, '09:30');

        expect(view).toMatchObject({
          status: 'CONFIRMADO',
          startTime: '09:30',
          rescheduledAt: null,
          reprogramDeadline: null,
        });
        expect(policies.policyFor).not.toHaveBeenCalled();
        expect(prisma.appointment.update).toHaveBeenCalledWith({
          where: {
            id: APPOINTMENT_ID,
            patient_id: PATIENT_ID,
            status: 'A_REPROGRAMAR',
            scheduled_at: new Date(A_REPROGRAMAR.scheduled_at),
            reprogram_deadline: { gt: NOW },
          },
          data: {
            scheduled_at: toInstant(NEXT_MONDAY, '09:30'),
            duration_minutes: 30,
            status: 'CONFIRMADO',
            reprogram_deadline: null,
            updated_at: NOW,
          },
        });
        expect(inApp.notifyProfessional).toHaveBeenCalledWith(
          APPOINTMENT_ID,
          'TURNO_REPROGRAMADO',
          NOW,
          { previousScheduledAt: A_REPROGRAMAR.scheduled_at },
          { replace: true },
        );
      });

      it('aunque el paciente ya haya reprogramado una vez, puede elegir', async () => {
        results = [
          read({
            ...A_REPROGRAMAR,
            rescheduled_at: '2026-08-10T12:00:00.000Z',
          }),
          NO_COLLISION,
        ];
        prisma.appointment.update.mockResolvedValue(reprogramado);

        await expect(reschedule(NEXT_MONDAY, '09:30')).resolves.toMatchObject({
          status: 'CONFIRMADO',
        });
      });

      it('puede volver al mismo horario si el profesional lo ofrece de nuevo', async () => {
        results = [read(A_REPROGRAMAR), NO_COLLISION];
        prisma.appointment.update.mockResolvedValue(reprogramado);

        await expect(reschedule(NEXT_MONDAY, '10:00')).resolves.toBeDefined();
      });

      it('con el plazo vencido da 409 y no mueve nada', async () => {
        results = [
          read({
            ...A_REPROGRAMAR,
            reprogram_deadline: '2026-08-17T10:59:00.000Z',
          }),
        ];

        await expect(reschedule(NEXT_MONDAY, '09:30')).rejects.toThrow(
          /Venció el plazo/,
        );
        expect(prisma.appointment.update).not.toHaveBeenCalled();
      });

      it('si el job o el reembolso lo resolvieron en el medio, da 409', async () => {
        results = [read(A_REPROGRAMAR), NO_COLLISION];
        prisma.appointment.update.mockRejectedValue(
          Object.assign(new Error('not found'), { code: 'P2025' }),
        );

        await expect(reschedule(NEXT_MONDAY, '09:30')).rejects.toBeInstanceOf(
          ConflictException,
        );
        expect(inApp.notifyProfessional).not.toHaveBeenCalled();
      });

      it('el profesional no puede elegir por el paciente', async () => {
        results = [read(A_REPROGRAMAR)];

        await expect(
          reschedule(NEXT_MONDAY, '09:30', PRO_ID),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });
    });

    it('usa la política congelada en el turno, no la vigente del profesional (ENG-179)', async () => {
      // Al reservar valía 24 h; después el profesional la subió a 48 h. Faltan
      // 30 h: con la del turno corresponde la devolución total.
      results = [
        read({
          ...PAID,
          scheduled_at: '2026-08-18T17:00:00.000Z',
          policy_hours_full_refund: 24,
          policy_hours_partial_refund: 6,
          policy_partial_refund_percent: 50,
        }),
        NO_COLLISION,
      ];
      policies.policyFor.mockResolvedValue({
        hoursFullRefund: 48,
        hoursPartialRefund: 12,
        partialRefundPercent: 30,
      });
      prisma.appointment.update.mockResolvedValue(
        updatedTo(PAID, NEXT_MONDAY, '09:30'),
      );

      await expect(reschedule(NEXT_MONDAY, '09:30')).resolves.toMatchObject({
        status: 'CONFIRMADO',
      });
      expect(policies.policyFor).not.toHaveBeenCalled();
    });

    it('un turno anterior a ENG-65, sin política congelada, usa la vigente', async () => {
      results = [read({ ...PAID, scheduled_at: '2026-08-18T17:00:00.000Z' })];
      policies.policyFor.mockResolvedValue({
        hoursFullRefund: 48,
        hoursPartialRefund: 12,
        partialRefundPercent: 30,
      });

      await expect(reschedule(NEXT_MONDAY, '09:30')).rejects.toThrow(
        /hasta 48 horas antes/,
      );
      expect(policies.policyFor).toHaveBeenCalledWith(PRO_ID);
    });

    it('un turno pagado sin la anticipación de la devolución total no se reprograma', async () => {
      // Faltan 2 horas: cancelarlo hoy no devuelve nada.
      results = [read({ ...PAID, scheduled_at: UNPAID.scheduled_at })];

      await expect(reschedule(MONDAY, '10:30')).rejects.toThrow(
        /hasta 24 horas antes.*no te corresponde devolución/,
      );
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('con devolución parcial lo dice en el mensaje', async () => {
      // Faltan 10 horas: le correspondería el 50 %.
      results = [read({ ...PAID, scheduled_at: '2026-08-17T21:00:00.000Z' })];

      await expect(reschedule(MONDAY, '10:30')).rejects.toThrow(
        /te corresponde el 50 % de devolución/,
      );
    });

    it('se reprograma una sola vez', async () => {
      results = [
        read({ ...UNPAID, rescheduled_at: '2026-08-17T10:55:00.000Z' }),
      ];

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(
        /ya se reprogramó una vez/,
      );
    });

    it('una reserva sin pagar con la retención vencida no se mueve', async () => {
      results = [read({ ...UNPAID, created_at: '2026-08-17T10:30:00.000Z' })];

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(
        /no se pagó a tiempo/,
      );
    });

    it('el mismo horario no es una reprogramación', async () => {
      results = [read(UNPAID)];

      await expect(reschedule(MONDAY, '10:00')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('solo el paciente reprograma, y un turno ajeno no existe', async () => {
      results = [read(UNPAID)];
      await expect(reschedule(MONDAY, '09:30', PRO_ID)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      results = [read(null)];
      await expect(reschedule(MONDAY, '09:30')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('un turno ya cancelado no se reprograma', async () => {
      results = [read({ ...UNPAID, status: 'CANCELADO' })];

      await expect(reschedule(MONDAY, '09:30')).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('un horario ocupado no se puede elegir', async () => {
      results = [read(UNPAID)];
      prisma.appointment.findMany.mockResolvedValue([
        {
          scheduled_at: toInstant(MONDAY, '09:30'),
          duration_minutes: 30,
        },
      ]);

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(
        /ya está reservado/,
      );
    });

    it('el propio turno no cuenta como superpuesto para el paciente', async () => {
      results = [
        read(UNPAID),
        {
          data: [
            {
              id: APPOINTMENT_ID,
              scheduled_at: toInstant(MONDAY, '09:30').toISOString(),
              duration_minutes: 30,
            },
          ],
          error: null,
        },
      ];
      prisma.appointment.update.mockResolvedValue(
        updatedTo(UNPAID, MONDAY, '09:30'),
      );

      await expect(reschedule(MONDAY, '09:30')).resolves.toMatchObject({
        startTime: '09:30',
      });
    });

    it('otro turno del paciente en ese horario sí lo impide', async () => {
      results = [
        read(UNPAID),
        {
          data: [
            {
              id: 'otro-turno',
              scheduled_at: toInstant(MONDAY, '09:30').toISOString(),
              duration_minutes: 30,
            },
          ],
          error: null,
        },
      ];

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(/se superpone/);
    });

    it('si otro lo reservó en el medio, 409 sin pisar nada', async () => {
      results = [read(UNPAID), NO_COLLISION];
      prisma.appointment.update.mockRejectedValue({ code: 'P2002' });

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(
        /lo acaba de reservar otra persona/,
      );
    });

    it('revalida el estado exacto que se leyó: un turno pagado en el medio no se mueve', async () => {
      results = [read(PAID), NO_COLLISION];
      prisma.appointment.update.mockResolvedValue(
        updatedTo(PAID, NEXT_MONDAY, '09:30'),
      );

      await reschedule(NEXT_MONDAY, '09:30');

      expect(prisma.appointment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'CONFIRMADO' }),
        }),
      );
    });

    it('si armar la vista falla después del update, el profesional igual se entera', async () => {
      results = [read(PAID), NO_COLLISION];
      prisma.appointment.update.mockResolvedValue(
        updatedTo(PAID, NEXT_MONDAY, '09:30'),
      );
      prisma.professional.findMany.mockRejectedValueOnce(new Error('boom'));

      await expect(reschedule(NEXT_MONDAY, '09:30')).rejects.toThrow('boom');
      expect(inApp.notifyProfessional).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'TURNO_REPROGRAMADO',
        NOW,
        { previousScheduledAt: PAID.scheduled_at },
        { replace: false },
      );
    });

    it('si el turno cambió entre la lectura y la escritura, 409', async () => {
      results = [read(UNPAID), NO_COLLISION];
      prisma.appointment.update.mockRejectedValue({ code: 'P2025' });

      await expect(reschedule(MONDAY, '09:30')).rejects.toThrow(
        /cambió mientras lo reprogramabas/,
      );
    });
  });

  describe('cancel', () => {
    const APPOINTMENT_ID = INSERTED_ROW.id;
    /** Lectura previa: el turno existe, es del paciente y todavía no pasó. */
    const READ_OK = { data: INSERTED_ROW, error: null };

    const cancel = (userId = PATIENT_ID) =>
      service.cancel(TOKEN, userId, APPOINTMENT_ID, NOW);

    it('cancela un turno futuro propio', async () => {
      results = [READ_OK];

      const view = await cancel();

      expect(view).toMatchObject({
        id: APPOINTMENT_ID,
        status: 'CANCELADO',
        date: MONDAY,
        startTime: '10:00',
        price: 15000,
        // Para la historia del turno en la app: cuándo se reservó y se canceló.
        createdAt: '2026-08-01T12:00:00.000Z',
        cancelledAt: '2026-08-02T15:30:00.000Z',
      });
    });

    it('revalida las tres condiciones en el where del update', async () => {
      results = [READ_OK];

      await cancel();

      // Sin esto la validación viviría solo en los `if` de arriba y la ventana
      // entre la lectura y la escritura quedaría abierta.
      expect(prisma.appointment.update).toHaveBeenCalledWith({
        where: {
          id: APPOINTMENT_ID,
          patient_id: PATIENT_ID,
          status: { in: ['RESERVADO_SIN_PAGAR', 'CONFIRMADO'] },
          scheduled_at: { gt: NOW },
        },
        data: {
          status: 'CANCELADO',
          // ADR-018, caso 10: queda quién canceló.
          cancelled_by: 'PACIENTE',
          cancelled_at: NOW,
          updated_at: NOW,
        },
      });
    });

    it('vence el link de pago del turno cancelado', async () => {
      // Si no, la pestaña de MercadoPago que quedó abierta cobraría un turno
      // que ya no existe.
      results = [READ_OK];

      await cancel();

      expect(payments.expireCheckout).toHaveBeenCalledWith(APPOINTMENT_ID, NOW);
    });

    it('si la cancelación falla, el link de pago sigue vivo', async () => {
      results = [READ_OK];
      prisma.appointment.update.mockRejectedValue({ code: 'P2025' });

      await expect(cancel()).rejects.toBeInstanceOf(ConflictException);
      expect(payments.expireCheckout).not.toHaveBeenCalled();
      expect(inApp.notifyProfessional).not.toHaveBeenCalled();
    });

    it('avisa al profesional cuando se cancela un turno confirmado (ENG-69)', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'CONFIRMADO' }, error: null },
      ];

      await cancel();

      expect(inApp.notifyProfessional).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'TURNO_CANCELADO',
        NOW,
      );
    });

    it('no avisa la cancelación de una reserva sin pagar, que nunca se le anunció', async () => {
      results = [READ_OK];
      refunds.refundCancellation.mockResolvedValue({
        percent: 100,
        amount: 0,
        status: null,
      });

      await cancel();

      expect(inApp.notifyProfessional).not.toHaveBeenCalled();
      // Tampoco hay comprobante: no se pagó nada.
      expect(notices.patientCancelled).not.toHaveBeenCalled();
    });

    it('le manda al paciente el comprobante con lo que se le devuelve (ENG-208)', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'CONFIRMADO' }, error: null },
      ];

      await cancel();

      expect(notices.patientCancelled).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        { percent: 100, amount: 15000, status: 'PROCESADO' },
        NOW,
      );
    });

    it('si el pago se aprobó entre la lectura y el UPDATE, reembolsa y avisa', async () => {
      // La lectura vio `RESERVADO_SIN_PAGAR`; el webhook confirmó en el medio.
      results = [READ_OK];

      const view = await cancel();

      expect(refunds.refundCancellation).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        NOW,
      );
      expect(view.refund.status).toBe('PROCESADO');
      expect(inApp.notifyProfessional).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        'TURNO_CANCELADO',
        NOW,
      );
    });

    it('reembolsa un turno confirmado y devuelve lo reembolsado (ENG-65)', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'CONFIRMADO' }, error: null },
      ];

      const view = await cancel();

      expect(refunds.refundCancellation).toHaveBeenCalledWith(
        APPOINTMENT_ID,
        NOW,
      );
      expect(view.refund).toEqual({
        percent: 100,
        amount: 15000,
        status: 'PROCESADO',
      });
    });

    it('una reserva sin pagar no tiene nada que reembolsar', async () => {
      results = [READ_OK];
      refunds.refundCancellation.mockResolvedValue({
        percent: 0,
        amount: 0,
        status: null,
      });

      const view = await cancel();

      expect(view.refund).toEqual({ percent: 0, amount: 0, status: null });
    });

    it('si la cancelación falla, no reembolsa nada', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'CONFIRMADO' }, error: null },
      ];
      prisma.appointment.update.mockRejectedValue({ code: 'P2025' });

      await expect(cancel()).rejects.toBeInstanceOf(ConflictException);
      expect(refunds.refundCancellation).not.toHaveBeenCalled();
    });

    it('un turno que RLS no devuelve es un 404, no un 403', async () => {
      results = [{ data: null, error: null }];

      await expect(cancel()).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('el profesional ve el turno pero no puede cancelarlo', async () => {
      results = [READ_OK];

      await expect(cancel(PRO_ID)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('no se puede cancelar un turno que ya pasó', async () => {
      results = [
        {
          data: { ...INSERTED_ROW, scheduled_at: '2026-08-17T10:00:00.000Z' },
          error: null,
        },
      ];

      await expect(cancel()).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('no se puede cancelar dos veces', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'CANCELADO' }, error: null },
      ];

      await expect(cancel()).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('un turno completado tampoco se cancela', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'COMPLETADO' }, error: null },
      ];

      await expect(cancel()).rejects.toBeInstanceOf(ConflictException);
    });

    it('si el estado cambia entre la lectura y el update, sale 409', async () => {
      results = [READ_OK];
      // P2025: el `where` no matcheó. Es la carrera real —doble click, o el job
      // de ENG-101 liberando el turno en el medio.
      prisma.appointment.update.mockRejectedValue({ code: 'P2025' });

      await expect(cancel()).rejects.toBeInstanceOf(ConflictException);
    });

    it('un fallo de la lectura sale como 500', async () => {
      results = [{ data: null, error: { code: '42501' } }];

      await expect(cancel()).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
    });

    it('un fallo inesperado del update sale como 500, no como 409', async () => {
      results = [READ_OK];
      prisma.appointment.update.mockRejectedValue(new Error('connection lost'));

      await expect(cancel()).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
    });
  });
  describe('cancellationQuote', () => {
    const APPOINTMENT_ID = INSERTED_ROW.id;
    const quote = (userId = PATIENT_ID) =>
      service.cancellationQuote(TOKEN, userId, APPOINTMENT_ID, NOW);

    it('cotiza el reembolso de un turno confirmado sin cancelarlo', async () => {
      results = [
        { data: { ...INSERTED_ROW, status: 'CONFIRMADO' }, error: null },
      ];

      await expect(quote()).resolves.toEqual({
        percent: 50,
        amount: 7500,
        status: null,
      });
      expect(refunds.quote).toHaveBeenCalledWith(APPOINTMENT_ID, NOW);
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('una reserva sin pagar cotiza 0 (el service de reembolsos lo resuelve)', async () => {
      results = [{ data: INSERTED_ROW, error: null }];
      refunds.quote.mockResolvedValue({
        percent: 100,
        amount: 0,
        status: null,
      });

      await expect(quote()).resolves.toEqual({
        percent: 100,
        amount: 0,
        status: null,
      });
    });

    it('un error de lectura en la cotización no dice que falló la cancelación', async () => {
      results = [{ data: null, error: { message: 'boom' } }];

      await expect(quote()).rejects.toThrow(/reembolso/);
    });

    it('el profesional no puede cotizar la cancelación', async () => {
      results = [{ data: INSERTED_ROW, error: null }];

      await expect(quote(PRO_ID)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
