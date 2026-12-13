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
  RECHECK_BATCH,
  RECHECK_BUDGET_MS,
  SisaRejectedError,
  reviewSignature,
} from './license-recheck.service';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

type Result = Pick<LicenseRegistryCheck, 'outcome' | 'mismatches' | 'reason'>;

function result(
  outcome: LicenseRegistryCheck['outcome'],
  mismatches: LicenseRegistryCheck['mismatches'] = [],
  reason: LicenseRegistryCheck['reason'] = outcome === 'NO_DISPONIBLE'
    ? 'TIMEOUT'
    : null,
): Result {
  return { outcome, mismatches, reason };
}

interface Options {
  enabled?: boolean;
  due?: string[];
  results?: Record<string, Result | Error>;
  /** La última consulta que coincidió, por profesional. */
  lastMatch?: Record<string, Date>;
  /** Marcas anteriores (posteriores a la última coincidencia). */
  flags?: Record<string, unknown[]>;
}

function setup(options: Options = {}) {
  const created: { action: string; resource_id: string; metadata?: unknown }[] =
    [];
  const prisma = {
    $queryRaw: jest
      .fn()
      .mockResolvedValue((options.due ?? ['p-1']).map((id) => ({ id }))),
    professional: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: {
      findFirst: jest.fn(({ where }: { where: { resource_id: string } }) => {
        const at = options.lastMatch?.[where.resource_id];
        return Promise.resolve(at ? { created_at: at } : null);
      }),
      findMany: jest.fn(({ where }: { where: { resource_id: string } }) =>
        Promise.resolve(
          (options.flags?.[where.resource_id] ?? []).map((metadata) => ({
            metadata,
          })),
        ),
      ),
      create: jest.fn(
        ({
          data,
        }: {
          data: { action: string; resource_id: string; metadata?: unknown };
        }) => {
          created.push(data);
          return Promise.resolve({});
        },
      ),
    },
  };
  const checks = {
    check: jest.fn((id: string, _actor: null, at: Date) => {
      const r = options.results?.[id] ?? result('COINCIDE');
      return r instanceof Error
        ? Promise.reject(r)
        : Promise.resolve({ ...r, at: at.toISOString() });
    }),
  };
  const registry = { enabled: options.enabled ?? true } as LicenseRegistry;
  const service = new LicenseRecheckService(
    prisma as unknown as PrismaService,
    registry,
    checks as unknown as LicenseCheckService,
  );
  const sleep = jest.fn().mockResolvedValue(undefined);
  service.sleep = sleep;
  const flagged = () =>
    created.filter((c) => c.action === LICENSE_REVIEW_FLAGGED);
  return { service, prisma, checks, sleep, flagged };
}

describe('LicenseRecheckService (ENG-245)', () => {
  it('test_should_do_nothing_given_no_sisa_credentials', async () => {
    const t = setup({ enabled: false });

    await expect(t.service.recheckDue(() => NOW)).resolves.toMatchObject({
      skipped: true,
      checked: 0,
    });
    expect(t.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(t.checks.check).not.toHaveBeenCalled();
  });

  it('test_should_flag_professional_given_refeps_license_not_enabled', async () => {
    const t = setup({
      results: { 'p-1': result('NO_COINCIDE', ['NO_HABILITADA']) },
    });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, flagged: 1 });
    expect(t.checks.check).toHaveBeenCalledWith('p-1', null, NOW);
    expect(t.flagged()).toEqual([
      expect.objectContaining({
        resource_id: 'p-1',
        metadata: {
          outcome: 'NO_COINCIDE',
          mismatches: ['NO_HABILITADA'],
          signature: 'NO_COINCIDE:NO_HABILITADA',
        },
      }),
    ]);
  });

  it('test_should_not_change_status_given_flagged_license', async () => {
    const t = setup({
      results: { 'p-1': result('NO_COINCIDE', ['NO_HABILITADA']) },
    });

    await t.service.recheckDue(() => NOW);

    expect(t.prisma.professional.update).not.toHaveBeenCalled();
    expect(t.prisma.professional.updateMany).not.toHaveBeenCalled();
  });

  it('test_should_skip_given_refeps_unavailable', async () => {
    const t = setup({ results: { 'p-1': result('NO_DISPONIBLE') } });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, flagged: 0, unavailable: 1 });
    expect(t.flagged()).toHaveLength(0);
  });

  it('test_should_not_flag_again_given_same_difference_already_flagged_or_dismissed', async () => {
    // La marca de la semana pasada (pendiente o con "Ya lo revisé") alcanza.
    const t = setup({
      results: { 'p-1': result('NO_COINCIDE', ['NO_HABILITADA']) },
      flags: {
        'p-1': [{ outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] }],
      },
    });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary.flagged).toBe(0);
    expect(t.flagged()).toHaveLength(0);
  });

  it('test_should_flag_given_new_difference_after_previous_flag', async () => {
    const t = setup({
      results: { 'p-1': result('NO_FIGURA') },
      lastMatch: { 'p-1': ago(30) },
      flags: { 'p-1': [{ signature: 'NO_COINCIDE:NO_HABILITADA' }] },
    });

    await t.service.recheckDue(() => NOW);

    expect(t.flagged()).toHaveLength(1);
  });

  it('test_should_only_look_at_flags_after_last_match', async () => {
    const t = setup({
      results: { 'p-1': result('NO_COINCIDE', ['NO_HABILITADA']) },
      lastMatch: { 'p-1': ago(14) },
    });

    await t.service.recheckDue(() => NOW);

    expect(t.prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          action: LICENSE_REVIEW_FLAGGED,
          created_at: { gt: ago(14) },
        }) as unknown,
      }),
    );
  });

  it('test_should_flag_change_given_it_matched_before_even_if_last_week_was_unavailable', async () => {
    // La base es la última coincidencia, no la consulta anterior (que pudo ser
    // un NO_DISPONIBLE).
    const t = setup({
      results: { 'p-1': result('NO_FIGURA') },
      lastMatch: { 'p-1': ago(14) },
    });

    await t.service.recheckDue(() => NOW);

    expect(t.flagged()).toHaveLength(1);
  });

  it('test_should_not_flag_given_jurisdiction_that_never_reported', async () => {
    const t = setup({ results: { 'p-1': result('NO_FIGURA') } });

    await t.service.recheckDue(() => NOW);

    expect(t.flagged()).toHaveLength(0);
  });

  it('test_should_not_flag_given_only_unknown_state', async () => {
    // Si SISA cambia el texto de `estado`, no se marca a nadie.
    const t = setup({
      results: { 'p-1': result('NO_COINCIDE', ['ESTADO_DESCONOCIDO']) },
      lastMatch: { 'p-1': ago(7) },
    });

    await t.service.recheckDue(() => NOW);

    expect(t.flagged()).toHaveLength(0);
  });

  it('test_should_stop_run_with_error_given_sisa_rejects_account', async () => {
    for (const reason of ['AUTENTICACION', 'CUOTA'] as const) {
      const t = setup({
        due: ['p-1', 'p-2'],
        results: { 'p-1': result('NO_DISPONIBLE', [], reason) },
      });

      await expect(t.service.recheckDue(() => NOW)).rejects.toBeInstanceOf(
        SisaRejectedError,
      );
      expect(t.checks.check).toHaveBeenCalledTimes(1);
    }
  });

  it('test_should_continue_with_others_given_one_check_throws', async () => {
    const t = setup({
      due: ['p-1', 'p-2'],
      results: { 'p-1': new NotFoundException() },
    });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary).toMatchObject({ checked: 1, failed: 1 });
    expect(t.checks.check).toHaveBeenCalledTimes(2);
  });

  it('test_should_pause_between_calls_given_many_due', async () => {
    const ids = Array.from({ length: RECHECK_BATCH }, (_, i) => `p-${i}`);
    const t = setup({ due: ids });

    const summary = await t.service.recheckDue(() => NOW);

    expect(summary.checked).toBe(RECHECK_BATCH);
    expect(t.sleep).toHaveBeenCalledTimes(RECHECK_BATCH - 1);
  });

  it('test_should_leave_rest_for_next_run_given_time_budget_exceeded', async () => {
    let clock = NOW.getTime();
    const t = setup({ due: ['p-1', 'p-2', 'p-3'] });
    t.checks.check.mockImplementation((_id: string, _a: null, at: Date) => {
      clock += RECHECK_BUDGET_MS; // cada consulta "tarda" todo el presupuesto
      return Promise.resolve({ ...result('COINCIDE'), at: at.toISOString() });
    });

    const summary = await t.service.recheckDue(() => new Date(clock));

    expect(summary.checked).toBe(2);
  });

  it('test_should_order_due_in_database_without_candidates_cap', async () => {
    const t = setup();

    await t.service.recheckDue(() => NOW);

    const [sql] = t.prisma.$queryRaw.mock.calls[0] as [TemplateStringsArray];
    const text = sql.join('?');
    expect(text).toContain("p.status = 'VALIDADO'");
    expect(text).toContain('p.dni is not null');
    expect(text).toContain('nulls first');
  });
});

describe('reviewSignature (ENG-245)', () => {
  it('test_should_ignore_unknown_state_in_signature', () => {
    expect(
      reviewSignature({
        outcome: 'NO_COINCIDE',
        mismatches: ['ESTADO_DESCONOCIDO', 'APELLIDO'],
      }),
    ).toBe('NO_COINCIDE:APELLIDO');
    expect(
      reviewSignature({
        outcome: 'NO_COINCIDE',
        mismatches: ['ESTADO_DESCONOCIDO'],
      }),
    ).toBeNull();
  });

  it('test_should_not_sign_match_or_unavailable', () => {
    expect(reviewSignature({ outcome: 'COINCIDE', mismatches: [] })).toBeNull();
    expect(
      reviewSignature({ outcome: 'NO_DISPONIBLE', mismatches: [] }),
    ).toBeNull();
  });

  it('test_should_sign_same_given_mismatches_in_other_order', () => {
    expect(
      reviewSignature({
        outcome: 'NO_COINCIDE',
        mismatches: ['JURISDICCION', 'APELLIDO'],
      }),
    ).toBe(
      reviewSignature({
        outcome: 'NO_COINCIDE',
        mismatches: ['APELLIDO', 'JURISDICCION'],
      }),
    );
  });
});

describe('pendingReviews y dismiss (ENG-245)', () => {
  const PRO = {
    profile_id: 'p-1',
    first_name: 'Ana',
    last_name: 'García',
    license_number: 'MP 45120',
    license_jurisdiction: 'CORDOBA',
  };

  function withFlag(resolutions: Date[]) {
    const t = setup();
    t.prisma.$queryRaw.mockResolvedValue([
      {
        resource_id: 'p-1',
        created_at: ago(2),
        metadata: { outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] },
      },
    ]);
    (t.prisma.auditLog.findMany as jest.Mock).mockResolvedValue(
      resolutions.map((created_at) => ({ resource_id: 'p-1', created_at })),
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
        flaggedAt: ago(2).toISOString(),
        check: { outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] },
      },
    ]);
  });

  it('test_should_hide_flag_given_later_dismissal_or_matching_check', async () => {
    const t = withFlag([ago(1)]);

    await expect(t.service.pendingReviews()).resolves.toEqual([]);
  });

  it('test_should_keep_flag_given_resolution_before_it', async () => {
    const t = withFlag([ago(5)]);

    await expect(t.service.pendingReviews()).resolves.toHaveLength(1);
  });

  it('test_should_audit_dismissal_given_admin_reviewed', async () => {
    const t = setup();
    t.prisma.professional.findUnique.mockResolvedValue({
      profile: { deleted_at: null },
    });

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

  it('test_should_return_404_given_dismissal_of_unknown_professional', async () => {
    const t = setup();
    t.prisma.professional.findUnique.mockResolvedValue(null);

    await expect(
      t.service.dismiss('p-x', 'admin-1', NOW),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
