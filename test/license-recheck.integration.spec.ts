import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../generated/prisma';
import { LicenseCheckService } from '../src/admin/license-registry/license-check.service';
import { LicenseRecheckService } from '../src/admin/license-registry/license-recheck.service';
import {
  LicenseRegistry,
  type LicenseCheckResult,
} from '../src/admin/license-registry/license-registry';
import type { PrismaService } from '../src/prisma/prisma.service';

/**
 * La reverificación (ENG-245) contra Postgres de verdad: a quién le toca, el
 * filtro JSON de la historia y las matrículas a revisar son SQL.
 *
 * Ningún caso depende de fechas puestas a mano: con el trigger de ENG-145,
 * `created_at` es siempre la hora del servidor. Por eso se corre "dentro de una
 * semana".
 */
describe('Reverificación de matrículas (integration)', () => {
  const prisma = new PrismaClient();
  const result = (
    outcome: LicenseCheckResult['outcome'],
    mismatches: LicenseCheckResult['mismatches'] = [],
    reason: LicenseCheckResult['reason'] = null,
  ): LicenseCheckResult => ({ outcome, mismatches, reason });
  const NOT_ENABLED = result('NO_COINCIDE', ['NO_HABILITADA']);

  const check = jest.fn<Promise<LicenseCheckResult>, []>();
  const registry = {
    source: 'refeps',
    enabled: true,
    check,
  } as unknown as LicenseRegistry;
  const db = prisma as unknown as PrismaService;
  const checks = new LicenseCheckService(db, registry);
  const service = new LicenseRecheckService(db, registry, checks);
  service.sleep = () => Promise.resolve();

  const pro: string = randomUUID();
  const inAWeek = () => new Date(Date.now() + 8 * 24 * 60 * 60_000);

  beforeAll(async () => {
    await prisma.profile.create({
      data: {
        id: pro,
        email: `pro-${pro}@test.local`,
        role: 'PROFESIONAL',
      },
    });
    await prisma.professional.create({
      data: {
        profile_id: pro,
        first_name: 'Test',
        last_name: 'Recheck',
        license_number: `MP-${pro.slice(0, 8)}`,
        dni: '30123456',
        status: 'VALIDADO',
      },
    });
  });

  afterEach(async () => {
    await prisma.auditLog.deleteMany({ where: { resource_id: pro } });
    check.mockReset();
  });

  afterAll(async () => {
    await prisma.professional.deleteMany({ where: { profile_id: pro } });
    await prisma.profile.deleteMany({ where: { id: pro } });
    await prisma.$disconnect();
  });

  async function run(response: LicenseCheckResult, now = inAWeek) {
    check.mockResolvedValue(response);
    return service.recheckDue(now);
  }

  const pending = async () =>
    (await service.pendingReviews()).filter((item) => item.id === pro);

  it('test_should_keep_dismissal_given_same_result_next_week', async () => {
    await expect(run(NOT_ENABLED)).resolves.toMatchObject({ flagged: 1 });
    await expect(pending()).resolves.toMatchObject([
      { id: pro, check: { mismatches: ['NO_HABILITADA'] } },
    ]);

    await service.dismiss(pro, pro);
    await expect(run(NOT_ENABLED)).resolves.toMatchObject({
      checked: 1,
      flagged: 0,
    });
    await expect(pending()).resolves.toEqual([]);
  });

  it('test_should_flag_change_given_unavailable_in_between', async () => {
    await run(result('COINCIDE'));
    await run(result('NO_DISPONIBLE', [], 'TIMEOUT'));

    await expect(run(result('NO_FIGURA'))).resolves.toMatchObject({
      flagged: 1,
    });
    await expect(pending()).resolves.toHaveLength(1);

    // Volvió a coincidir: la marca queda resuelta, y una baja posterior cuenta.
    await run(result('COINCIDE'));
    await expect(pending()).resolves.toEqual([]);
    await expect(run(result('NO_FIGURA'))).resolves.toMatchObject({
      flagged: 1,
    });
  });

  it('test_should_wait_a_week_given_checked_but_not_after_quota_failure', async () => {
    await run(result('COINCIDE'));
    await expect(
      run(result('COINCIDE'), () => new Date()),
    ).resolves.toMatchObject({ checked: 0 });

    await prisma.auditLog.deleteMany({ where: { resource_id: pro } });
    await expect(run(result('NO_DISPONIBLE', [], 'CUOTA'))).rejects.toThrow(
      'CUOTA',
    );
    await expect(
      run(result('COINCIDE'), () => new Date()),
    ).resolves.toMatchObject({ checked: 1 });
  });
});
