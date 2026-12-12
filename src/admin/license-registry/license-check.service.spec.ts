import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  LICENSE_REGISTRY_CHECK,
  LicenseCheckService,
  REGISTRATION_CHECKS_PER_DAY,
} from './license-check.service';
import type { LicenseRegistry } from './license-registry';

const PRO = '22222222-2222-4222-8222-222222222222';
const ADMIN = '99999999-9999-4999-8999-999999999999';
const NOW = new Date('2026-12-10T15:00:00.000Z');

function setup(
  professional: Record<string, unknown> | null = {
    dni: '30123456',
    last_name: 'García',
    license_number: 'MP 45120',
    license_jurisdiction: 'CORDOBA',
  },
) {
  const prisma = {
    professional: { findUnique: jest.fn().mockResolvedValue(professional) },
    auditLog: {
      create: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(0),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const check = jest
    .fn()
    .mockResolvedValue({ outcome: 'COINCIDE', mismatches: [], reason: null });
  const registry = { source: 'refeps', check } as unknown as LicenseRegistry;
  const service = new LicenseCheckService(
    prisma as unknown as PrismaService,
    registry,
  );
  return { service, prisma, check };
}

describe('LicenseCheckService (ENG-244)', () => {
  it('test_should_audit_only_summary_given_registry_answer', async () => {
    const t = setup();

    const result = await t.service.check(PRO, ADMIN, NOW);

    expect(t.check).toHaveBeenCalledWith({
      dni: '30123456',
      lastName: 'García',
      licenseNumber: 'MP 45120',
      jurisdiction: 'CORDOBA',
    });
    expect(result).toEqual({
      outcome: 'COINCIDE',
      mismatches: [],
      reason: null,
      at: NOW.toISOString(),
    });
    expect(t.prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        actor_id: ADMIN,
        action: LICENSE_REGISTRY_CHECK,
        resource_type: 'professionals',
        resource_id: PRO,
        metadata: {
          source: 'refeps',
          trigger: 'ADMIN',
          outcome: 'COINCIDE',
          mismatches: [],
          reason: null,
        },
        created_at: NOW,
      },
    });
  });

  it('test_should_not_query_registry_given_professional_without_dni', async () => {
    const t = setup({
      dni: null,
      last_name: 'García',
      license_number: '1',
      license_jurisdiction: null,
    });

    const result = await t.service.check(PRO, null, NOW);

    expect(t.check).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: 'NO_DISPONIBLE',
      reason: 'SIN_DNI',
    });
  });

  it('test_should_return_404_given_unknown_professional', async () => {
    const t = setup(null);

    await expect(t.service.check(PRO, ADMIN, NOW)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('test_should_never_change_professional_status_given_any_result', async () => {
    const t = setup();

    await t.service.check(PRO, ADMIN, NOW);

    expect(Object.keys(t.prisma.professional)).toEqual(['findUnique']);
  });

  it('test_should_register_professional_given_refeps_timeout', async () => {
    const t = setup();
    t.check.mockRejectedValue(new Error('boom'));

    // Desde el registro: no espera ni lanza.
    expect(() => t.service.checkInBackground(PRO)).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('test_should_return_latest_check_per_professional_given_history', async () => {
    const t = setup();
    t.prisma.$queryRaw.mockResolvedValue([
      {
        resource_id: PRO,
        created_at: new Date('2026-12-10T12:00:00Z'),
        metadata: { outcome: 'NO_FIGURA', mismatches: [], reason: null },
      },
    ]);

    const latest = await t.service.latest([PRO]);

    expect(latest.get(PRO)).toEqual({
      outcome: 'NO_FIGURA',
      mismatches: [],
      reason: null,
      at: '2026-12-10T12:00:00.000Z',
    });
  });

  it('test_should_not_query_database_given_no_professionals', async () => {
    const t = setup();

    await expect(t.service.latest([])).resolves.toEqual(new Map());
    expect(t.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('test_should_check_and_mark_trigger_given_registration_under_daily_cap', async () => {
    const t = setup();

    t.service.checkInBackground(PRO, NOW);
    await new Promise((resolve) => setImmediate(resolve));

    expect(t.prisma.auditLog.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        action: LICENSE_REGISTRY_CHECK,
        created_at: { gte: new Date('2026-12-09T15:00:00.000Z') },
        metadata: { path: ['trigger'], equals: 'REGISTRO' },
      }),
    });
    expect(t.check).toHaveBeenCalledTimes(1);
    expect(t.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actor_id: null,
        metadata: expect.objectContaining({ trigger: 'REGISTRO' }),
      }),
    });
  });

  it('test_should_skip_registry_given_registration_daily_cap_reached', async () => {
    const t = setup();
    t.prisma.auditLog.count.mockResolvedValue(REGISTRATION_CHECKS_PER_DAY);

    t.service.checkInBackground(PRO, NOW);
    await new Promise((resolve) => setImmediate(resolve));

    expect(t.check).not.toHaveBeenCalled();
    expect(t.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('test_should_mark_admin_trigger_given_admin_actor', async () => {
    const t = setup();

    await t.service.check(PRO, ADMIN, NOW);

    expect(t.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ trigger: 'ADMIN' }),
      }),
    });
  });
});
