import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { AppointmentCalendarService } from './appointment-calendar.service';

const ROW = {
  patient_id: 'paciente',
  status: 'CONFIRMADO',
  scheduled_at: new Date('2026-12-15T13:00:00.000Z'),
  duration_minutes: 30,
  created_at: new Date('2026-12-01T10:00:00.000Z'),
  updated_at: new Date('2026-12-01T10:05:00.000Z'),
  patient: { first_name: 'Ana', last_name: 'Paz' },
  professional: { first_name: 'Juan', last_name: 'Gómez, Dr; hijo' },
};

function build(row: unknown = ROW) {
  const findFirst = jest.fn().mockResolvedValue(row);
  const service = new AppointmentCalendarService(
    { appointment: { findFirst } } as unknown as PrismaService,
    { get: () => 'https://web.test' } as unknown as ConfigService,
  );
  return { service, findFirst };
}

const unfold = (ics: string) => ics.replace(/\r\n /g, '');
const sequence = (ics: string) => Number(/SEQUENCE:(\d+)/.exec(ics)?.[1]);

describe('AppointmentCalendarService', () => {
  it('test_should_return_valid_ics_with_stable_uid_given_participant', async () => {
    const { service, findFirst } = build();

    const ics = await service.ics('paciente', 'turno-1');

    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'turno-1',
          OR: [{ patient_id: 'paciente' }, { professional_id: 'paciente' }],
        },
      }),
    );
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    for (const line of ics.split('\r\n')) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    }
    const text = unfold(ics);
    expect(text).toContain('UID:turno-1@mediconnect\r\n');
    expect(text).toContain('DTSTART:20261215T130000Z');
    expect(text).toContain('DTEND:20261215T133000Z');
    expect(text).toContain('TRIGGER:-PT15M');
    expect(text).toContain(
      'SUMMARY:Consulta con Juan Gómez\\, Dr\\; hijo — MediConnect',
    );
    expect(text).toContain('https://web.test/turnos/turno-1');
  });

  it('al profesional le muestra al paciente', async () => {
    const ics = await build().service.ics('profesional', 'turno-1');

    expect(unfold(ics)).toContain('Consulta con Ana Paz');
  });

  it('test_should_return_404_given_non_participant', async () => {
    await expect(build(null).service.ics('otro', 'turno-1')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('test_should_increase_sequence_given_rescheduled_appointment', async () => {
    const before = await build().service.ics('paciente', 'turno-1');
    const after = await build({
      ...ROW,
      updated_at: new Date('2026-12-02T10:00:00.000Z'),
    }).service.ics('paciente', 'turno-1');

    expect(sequence(after)).toBeGreaterThan(sequence(before));
  });

  it('test_should_not_include_clinical_data_given_any_appointment', async () => {
    const { service, findFirst } = build();

    await service.ics('paciente', 'turno-1');

    const [{ select }] = findFirst.mock.calls[0] as [{ select: object }];
    expect(Object.keys(select).sort()).toEqual([
      'created_at',
      'duration_minutes',
      'patient',
      'patient_id',
      'professional',
      'scheduled_at',
      'status',
      'updated_at',
    ]);
  });
});
