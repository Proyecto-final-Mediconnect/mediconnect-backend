import { InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CommissionService } from './commission.service';

const PATIENT = '11111111-1111-4111-8111-111111111111';
const PRO = '22222222-2222-4222-8222-222222222222';
const APPOINTMENT = { id: 'apt-1', patient_id: PATIENT, professional_id: PRO };

const SETTINGS_ROW = {
  id: 1,
  commission_first_percent: new Prisma.Decimal(10),
  commission_followup_percent: new Prisma.Decimal(5),
  debt_recovery_cap_percent: new Prisma.Decimal(50),
  debt_delist_days: 30,
  updated_at: new Date(),
};

describe('CommissionService (ENG-210)', () => {
  let prisma: {
    platformSettings: { findUnique: jest.Mock };
    appointment: { count: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
  };
  let service: CommissionService;

  beforeEach(() => {
    prisma = {
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue(SETTINGS_ROW),
      },
      appointment: {
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    service = new CommissionService(prisma as unknown as PrismaService);
  });

  describe('freezeForBooking', () => {
    it('test_should_freeze_first_rate_given_no_prior_consultation', async () => {
      const frozen = await service.freezeForBooking(PATIENT, PRO);

      expect(frozen.commission_percent.toString()).toBe('10');
      expect(frozen.is_first_consultation).toBe(true);
      expect(prisma.appointment.count).toHaveBeenCalledWith({
        where: {
          patient_id: PATIENT,
          professional_id: PRO,
          // Los reservados sin pagar, cancelados y liberados no cuentan.
          status: {
            in: ['CONFIRMADO', 'A_REPROGRAMAR', 'COMPLETADO', 'NO_ASISTIO'],
          },
        },
      });
    });

    it('test_should_freeze_followup_rate_given_prior_consultation', async () => {
      prisma.appointment.count.mockResolvedValue(2);

      const frozen = await service.freezeForBooking(PATIENT, PRO);

      expect(frozen.commission_percent.toString()).toBe('5');
      expect(frozen.is_first_consultation).toBe(false);
    });

    it('test_should_use_configured_rates_given_changed_settings', async () => {
      prisma.platformSettings.findUnique.mockResolvedValue({
        ...SETTINGS_ROW,
        commission_first_percent: new Prisma.Decimal('12.5'),
      });

      const frozen = await service.freezeForBooking(PATIENT, PRO);

      expect(frozen.commission_percent.toString()).toBe('12.5');
    });

    it('test_should_fail_given_missing_platform_settings', async () => {
      prisma.platformSettings.findUnique.mockResolvedValue(null);

      await expect(service.freezeForBooking(PATIENT, PRO)).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe('preview (ENG-212)', () => {
    it('test_should_show_net_for_first_and_followup_given_price', async () => {
      await expect(service.preview(18000)).resolves.toEqual({
        price: 18000,
        firstConsultation: {
          commissionPercent: 10,
          commission: 1800,
          netBeforeMercadoPago: 16200,
        },
        followUp: {
          commissionPercent: 5,
          commission: 900,
          netBeforeMercadoPago: 17100,
        },
      });
    });

    it('test_should_round_to_cents_given_fractional_price', async () => {
      const preview = await service.preview(12345.67);

      expect(preview.followUp).toEqual({
        commissionPercent: 5,
        commission: 617.28,
        netBeforeMercadoPago: 11728.39,
      });
    });
  });

  describe('resolveForCheckout', () => {
    it('test_should_keep_followup_rate_without_queries_given_frozen_followup', async () => {
      prisma.appointment.findUnique.mockResolvedValue({
        commission_percent: new Prisma.Decimal(5),
        is_first_consultation: false,
      });

      const percent = await service.resolveForCheckout(APPOINTMENT);

      expect(percent.toString()).toBe('5');
      expect(prisma.appointment.count).not.toHaveBeenCalled();
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it('test_should_keep_first_rate_given_still_first_consultation', async () => {
      prisma.appointment.findUnique.mockResolvedValue({
        commission_percent: new Prisma.Decimal(10),
        is_first_consultation: true,
      });

      const percent = await service.resolveForCheckout(APPOINTMENT);

      expect(percent.toString()).toBe('10');
      expect(prisma.appointment.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: { not: 'apt-1' } }),
      });
      expect(prisma.appointment.update).not.toHaveBeenCalled();
    });

    it.each([
      ['primera consulta', '10', true],
      ['consulta siguiente', '5', false],
    ])(
      'test_should_keep_commission_given_existing_appointment (%s)',
      async (_caso, frozen, isFirst) => {
        // ENG-258: el administrador subió los porcentajes después de la reserva.
        prisma.platformSettings.findUnique.mockResolvedValue({
          ...SETTINGS_ROW,
          commission_first_percent: new Prisma.Decimal(15),
          commission_followup_percent: new Prisma.Decimal(8),
        });
        prisma.appointment.findUnique.mockResolvedValue({
          commission_percent: new Prisma.Decimal(frozen),
          is_first_consultation: isFirst,
        });

        const percent = await service.resolveForCheckout(APPOINTMENT);

        expect(percent.toString()).toBe(frozen);
        expect(prisma.appointment.update).not.toHaveBeenCalled();
      },
    );

    it('test_should_downgrade_to_followup_given_other_booking_paid_first', async () => {
      // Dos reservas simultáneas de un paciente nuevo: la otra ya se pagó.
      prisma.appointment.findUnique.mockResolvedValue({
        commission_percent: new Prisma.Decimal(10),
        is_first_consultation: true,
      });
      prisma.appointment.count.mockResolvedValue(1);

      const percent = await service.resolveForCheckout(APPOINTMENT);

      expect(percent.toString()).toBe('5');
      expect(prisma.appointment.update).toHaveBeenCalledWith({
        where: { id: 'apt-1' },
        data: {
          commission_percent: new Prisma.Decimal(5),
          is_first_consultation: false,
        },
      });
    });

    it.each([
      ['primera consulta', '15', true],
      ['consulta siguiente', '8', false],
    ])(
      'test_should_use_new_settings_given_null_commission_and_admin_change (%s)',
      async (_caso, expected, isFirst) => {
        // ENG-258: turno reservado antes de ENG-210 (sin comisión congelada) y
        // el administrador cambió los porcentajes: al pagar toma los nuevos.
        prisma.platformSettings.findUnique.mockResolvedValue({
          ...SETTINGS_ROW,
          commission_first_percent: new Prisma.Decimal(15),
          commission_followup_percent: new Prisma.Decimal(8),
        });
        prisma.appointment.findUnique.mockResolvedValue({
          commission_percent: null,
          is_first_consultation: null,
        });
        if (!isFirst) prisma.appointment.count.mockResolvedValue(1);

        const percent = await service.resolveForCheckout(APPOINTMENT);

        expect(percent.toString()).toBe(expected);
        expect(prisma.appointment.update).toHaveBeenCalledWith({
          where: { id: 'apt-1' },
          data: {
            commission_percent: new Prisma.Decimal(expected),
            is_first_consultation: isFirst,
          },
        });
      },
    );

    it('test_should_freeze_on_checkout_given_appointment_booked_before_eng210', async () => {
      prisma.appointment.findUnique.mockResolvedValue({
        commission_percent: null,
        is_first_consultation: null,
      });

      const percent = await service.resolveForCheckout(APPOINTMENT);

      expect(percent.toString()).toBe('10');
      expect(prisma.appointment.update).toHaveBeenCalledWith({
        where: { id: 'apt-1' },
        data: {
          commission_percent: new Prisma.Decimal(10),
          is_first_consultation: true,
        },
      });
    });
  });
});
