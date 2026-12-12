import { NotFoundException } from '@nestjs/common';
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
  RECHECK_BUDGET_MS,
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
    due?: string[];
    results?: Record<string, LicenseRegistryCheck>;
    matchedAt?: string;
    flags?: { outcome: string; mismatches: string[] }[];
  } = {},
) {
  const prisma = {
    $queryRaw: jest
      .fn()
      .mockResolvedValue((options.due ?? ['p-1']).map((id) => ({ id }))),
    professional: {
      findUnique: jest.fn().mockResolvedValue({ profile_id: 'p-1' }),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest
        .fn()
        .mockResolvedValue(
          options.matchedAt
            ? { created_at: new Date(options.matchedAt) }
            : null,
        ),
      findMany: jest
        .fn()
        .mockResolvedValue(
          (options.flags ?? []).map((metadata) => ({ metadata })),
        ),
    },
  };
  const checks = {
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

const NOT_ENABLED = check('NO_COINCIDE', ['NO_HABILITADA']);

describe('LicenseRecheckService (ENG-245)', () => {
  it('test_should_do_nothing_given_no_sisa_credentials', async () => {
    const t = setup({ enabled: false });

    await expect(t.service.recheckDue(() => NOW)).resolves.toEqual({
      skipped: true,
      checked: 0,
      flagged: 0,
      unavailable: 0,
      failed: 0,
    });
    expect(t.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(t.checks.check).not.toHaveBeenCalled();
  });

  it('test_should_flag_professional_given_refeps_license_not_enabled', async () => {
    const t = setup({ results: { 'p-1': NOT_ENABLED } });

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

  it('test_should_not_flag_again_given_same_result_already_flagged', async () => {
    // Pendiente o ya revisada: la marca está, no se repite.
    const t = setup({
      results: { 'p-1': NOT_ENABLED },
      flags: [{ outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] }],
    });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, flagged: 0 });
    expect(flagged(t.prisma)).toHaveLength(0);
  });

  it('test_should_only_count_flags_after_last_match_given_it_recovered', async () => {
    const t = setup({ results: { 'p-1': NOT_ENABLED }, matchedAt: ago(14) });

    await t.service.recheckDue(() => NOW);

    expect(t.prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          resource_type: 'professionals',
          resource_id: 'p-1',
          action: LICENSE_REVIEW_FLAGGED,
          created_at: { gt: new Date(ago(14)) },
        },
      }),
    );
  });

  it('test_should_not_change_status_given_flagged_license', async () => {
    const t = setup({ results: { 'p-1': NOT_ENABLED } });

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

  it.each(['AUTENTICACION', 'CUOTA'] as const)(
    'test_should_stop_and_fail_run_given_%s',
    async (reason) => {
      const t = setup({
        due: ['p-1', 'p-2'],
        results: { 'p-1': { ...check('NO_DISPONIBLE'), reason } },
      });

      await expect(t.service.recheckDue(() => NOW)).rejects.toThrow(reason);
      expect(t.checks.check).toHaveBeenCalledTimes(1);
    },
  );

  it('test_should_continue_given_one_check_throws', async () => {
    const t = setup({ due: ['p-1', 'p-2'] });
    t.checks.check.mockRejectedValueOnce(new Error('db'));

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, failed: 1 });
    expect(t.checks.check).toHaveBeenCalledTimes(2);
    expect(t.sleep).toHaveBeenCalledTimes(1);
  });

  it('test_should_fail_run_given_every_check_throws', async () => {
    const t = setup();
    t.checks.check.mockRejectedValue(new Error('db'));

    await expect(t.service.recheckDue(() => NOW)).rejects.toThrow('ninguna');
  });

  it('test_should_pause_between_calls_given_many_due', async () => {
    const t = setup({ due: ['p-1', 'p-2', 'p-3'] });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary.checked).toBe(3);
    expect(t.sleep).toHaveBeenCalledTimes(2);
  });

  it('test_should_leave_the_rest_given_time_budget_exceeded', async () => {
    const t = setup({ due: ['p-1', 'p-2', 'p-3'] });
    let elapsed = 0;
    t.sleep.mockImplementation(() => {
      elapsed = RECHECK_BUDGET_MS + 1;
      return Promise.resolve();
    });

    const summary = await t.service.recheckDue(
      () => new Date(NOW.getTime() + elapsed),
    );

    // La segunda ya estaba en la pausa; la tercera queda para la próxima.
    expect(summary.checked).toBe(2);
  });
});

describe('shouldFlag (ENG-245)', () => {
  const matched = { matched: true, flagged: [] };
  const never = { matched: false, flagged: [] };

  it('test_should_flag_mismatch_given_it_matched_before', () => {
    expect(shouldFlag(check('NO_FIGURA'), matched)).toBe(true);
    expect(shouldFlag(check('NO_COINCIDE', ['JURISDICCION']), matched)).toBe(
      true,
    );
  });

  it('test_should_not_flag_given_jurisdiction_that_never_reported', () => {
    // Nunca coincidió: no es una baja, es una jurisdicción que no informa.
    expect(shouldFlag(check('NO_FIGURA'), never)).toBe(false);
  });

  it('test_should_not_flag_given_match_or_unavailable', () => {
    expect(shouldFlag(check('COINCIDE'), matched)).toBe(false);
    expect(shouldFlag(check('NO_DISPONIBLE'), matched)).toBe(false);
  });

  it('test_should_not_flag_given_only_unknown_state', () => {
    expect(
      shouldFlag(check('NO_COINCIDE', ['ESTADO_DESCONOCIDO']), matched),
    ).toBe(false);
    expect(
      shouldFlag(
        check('NO_COINCIDE', ['ESTADO_DESCONOCIDO', 'APELLIDO']),
        matched,
      ),
    ).toBe(true);
  });

  it('test_should_flag_given_result_different_from_flagged', () => {
    const history = {
      matched: true,
      flagged: [check('NO_COINCIDE', ['APELLIDO'])],
    };
    expect(shouldFlag(check('NO_FIGURA'), history)).toBe(true);
    expect(
      shouldFlag(
        check('NO_COINCIDE', ['APELLIDO', 'ESTADO_DESCONOCIDO']),
        history,
      ),
    ).toBe(false);
  });
});

describe('dismiss (ENG-245)', () => {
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

  it('test_should_return_404_given_unknown_professional', async () => {
    const t = setup();
    t.prisma.professional.findUnique.mockResolvedValue(null);

    await expect(t.service.dismiss('nadie', 'admin-1', NOW)).rejects.toThrow(
      NotFoundException,
    );
    expect(t.prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
