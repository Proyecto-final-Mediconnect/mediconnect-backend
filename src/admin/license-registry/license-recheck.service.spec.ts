import type { PrismaService } from '../../prisma/prisma.service';
import type {
  LicenseCheckService,
  LicenseRegistryCheck,
} from './license-check.service';
import type { LicenseRegistry } from './license-registry';
import {
  LICENSE_REVIEW_DISMISSED,
  LICENSE_REVIEW_FLAGGED,
  LicenseRecheckService,
  RECHECK_BATCH,
  RECHECK_EVERY_DAYS,
  shouldFlag,
} from './license-recheck.service';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const ago = (days: number) =>
  new Date(NOW.getTime() - days * DAY).toISOString();

function check(
  outcome: LicenseRegistryCheck['outcome'],
  mismatches: LicenseRegistryCheck['mismatches'] = [],
  at = NOW.toISOString(),
): LicenseRegistryCheck {
  return {
    outcome,
    mismatches,
    reason: outcome === 'NO_DISPONIBLE' ? 'TIMEOUT' : null,
    at,
  };
}

function setup(
  options: {
    enabled?: boolean;
    professionals?: string[];
    latest?: Map<string, LicenseRegistryCheck>;
    results?: Record<string, LicenseRegistryCheck>;
  } = {},
) {
  const prisma = {
    professional: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          (options.professionals ?? ['p-1']).map((id) => ({ profile_id: id })),
        ),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const checks = {
    latest: jest.fn().mockResolvedValue(options.latest ?? new Map()),
    check: jest.fn((id: string) =>
      Promise.resolve(options.results?.[id] ?? check('COINCIDE')),
    ),
  };
  const registry = { enabled: options.enabled ?? true } as LicenseRegistry;
  const service = new LicenseRecheckService(
    prisma as unknown as PrismaService,
    registry,
    checks as unknown as LicenseCheckService,
  );
  const sleep = jest.fn().mockResolvedValue(undefined);
  service.sleep = sleep;
  return { service, prisma, checks, sleep };
}

const flagged = (prisma: ReturnType<typeof setup>['prisma']) =>
  (
    prisma.auditLog.create.mock.calls as [{ data: { action: string } }][]
  ).filter(([arg]) => arg.data.action === LICENSE_REVIEW_FLAGGED);

describe('LicenseRecheckService (ENG-245)', () => {
  it('test_should_do_nothing_given_no_sisa_credentials', async () => {
    const t = setup({ enabled: false });

    await expect(t.service.recheckDue(() => NOW)).resolves.toEqual({
      skipped: true,
      checked: 0,
      flagged: 0,
      unavailable: 0,
    });
    expect(t.prisma.professional.findMany).not.toHaveBeenCalled();
    expect(t.checks.check).not.toHaveBeenCalled();
  });

  it('test_should_flag_professional_given_refeps_license_not_enabled', async () => {
    const t = setup({
      results: { 'p-1': check('NO_COINCIDE', ['NO_HABILITADA']) },
    });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, flagged: 1 });
    expect(t.checks.check).toHaveBeenCalledWith('p-1', null, NOW);
    expect(flagged(t.prisma)).toEqual([
      [
        {
          data: {
            actor_id: null,
            action: LICENSE_REVIEW_FLAGGED,
            resource_type: 'professionals',
            resource_id: 'p-1',
            metadata: { outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] },
            created_at: NOW,
          },
        },
      ],
    ]);
  });

  it('test_should_not_change_status_given_flagged_license', async () => {
    const t = setup({
      results: { 'p-1': check('NO_COINCIDE', ['NO_HABILITADA']) },
    });

    await t.service.recheckDue(() => NOW);

    expect(t.prisma.professional.update).not.toHaveBeenCalled();
    expect(t.prisma.professional.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_skip_given_refeps_unavailable', async () => {
    const t = setup({ results: { 'p-1': check('NO_DISPONIBLE') } });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, flagged: 0, unavailable: 1 });
    expect(flagged(t.prisma)).toHaveLength(0);
  });

  it('test_should_only_check_validated_with_dni', async () => {
    const t = setup();

    await t.service.recheckDue(() => NOW);

    expect(t.prisma.professional.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'VALIDADO',
          dni: { not: null },
          profile: { deleted_at: null },
        },
      }),
    );
  });

  it('test_should_check_never_checked_and_oldest_first_given_weekly_cadence', async () => {
    const t = setup({
      professionals: ['reciente', 'vieja', 'nunca'],
      latest: new Map([
        ['reciente', check('COINCIDE', [], ago(RECHECK_EVERY_DAYS - 1))],
        ['vieja', check('COINCIDE', [], ago(RECHECK_EVERY_DAYS + 3))],
      ]),
    });

    await t.service.recheckDue(() => NOW);

    expect(t.checks.check.mock.calls.map(([id]) => id)).toEqual([
      'nunca',
      'vieja',
    ]);
  });

  it('test_should_pause_between_calls_and_cap_batch_given_many_due', async () => {
    const ids = Array.from({ length: RECHECK_BATCH + 3 }, (_, i) => `p-${i}`);
    const t = setup({ professionals: ids });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary.checked).toBe(RECHECK_BATCH);
    expect(t.sleep).toHaveBeenCalledTimes(RECHECK_BATCH - 1);
  });
});

describe('shouldFlag (ENG-245)', () => {
  it('test_should_flag_mismatch_given_previous_check_matched', () => {
    expect(shouldFlag(check('NO_FIGURA'), check('COINCIDE'))).toBe(true);
    expect(
      shouldFlag(check('NO_COINCIDE', ['JURISDICCION']), check('COINCIDE')),
    ).toBe(true);
  });

  it('test_should_not_flag_given_jurisdiction_that_never_reported', () => {
    // Nunca figuró: no es una baja, es una jurisdicción que no informa.
    expect(shouldFlag(check('NO_FIGURA'), check('NO_FIGURA'))).toBe(false);
    expect(shouldFlag(check('NO_FIGURA'), null)).toBe(false);
  });

  it('test_should_not_flag_given_match_or_unavailable', () => {
    expect(shouldFlag(check('COINCIDE'), check('COINCIDE'))).toBe(false);
    expect(shouldFlag(check('NO_DISPONIBLE'), check('COINCIDE'))).toBe(false);
  });
});

describe('pendingReviews (ENG-245)', () => {
  const PRO = {
    profile_id: 'p-1',
    first_name: 'Ana',
    last_name: 'García',
    license_number: 'MP 45120',
    license_jurisdiction: 'CORDOBA',
  };

  function withFlag(resolutions: { created_at: Date }[]) {
    const t = setup();
    t.prisma.auditLog.findMany
      .mockResolvedValueOnce([
        {
          resource_id: 'p-1',
          created_at: new Date(ago(2)),
          metadata: { outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] },
        },
      ])
      .mockResolvedValueOnce(
        resolutions.map((r) => ({ resource_id: 'p-1', ...r })),
      );
    t.prisma.professional.findMany.mockResolvedValue([PRO]);
    return t;
  }

  it('test_should_list_flagged_license_given_no_resolution', async () => {
    const t = withFlag([]);

    await expect(t.service.pendingReviews()).resolves.toEqual([
      {
        id: 'p-1',
        firstName: 'Ana',
        lastName: 'García',
        licenseNumber: 'MP 45120',
        licenseJurisdiction: 'CORDOBA',
        flaggedAt: ago(2),
        check: { outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] },
      },
    ]);
  });

  it('test_should_hide_flag_given_later_dismissal_or_matching_check', async () => {
    const t = withFlag([{ created_at: new Date(ago(1)) }]);

    await expect(t.service.pendingReviews()).resolves.toEqual([]);
  });

  it('test_should_keep_flag_given_resolution_before_it', async () => {
    const t = withFlag([{ created_at: new Date(ago(5)) }]);

    await expect(t.service.pendingReviews()).resolves.toHaveLength(1);
  });

  it('test_should_audit_dismissal_given_admin_reviewed', async () => {
    const t = setup();

    await t.service.dismiss('p-1', 'admin-1', NOW);

    expect(t.prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        actor_id: 'admin-1',
        action: LICENSE_REVIEW_DISMISSED,
        resource_type: 'professionals',
        resource_id: 'p-1',
        created_at: NOW,
      },
    });
  });
});
