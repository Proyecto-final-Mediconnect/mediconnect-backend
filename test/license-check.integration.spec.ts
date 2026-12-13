import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../generated/prisma';
import {
  LICENSE_REGISTRY_CHECK,
  LicenseCheckService,
  REGISTRATION_CHECKS_PER_DAY,
} from '../src/admin/license-registry/license-check.service';
import { LicenseRegistry } from '../src/admin/license-registry/license-registry';
import type { PrismaService } from '../src/prisma/prisma.service';

/**
 * La consulta al REFEPS (ENG-244) contra Postgres de verdad: lo que un mock no
 * prueba es el `distinct on` de la última consulta por profesional y el filtro
 * JSON (`metadata.trigger`) del tope diario por registros.
 */
describe('Consultas al REFEPS (integration)', () => {
  const prisma = new PrismaClient();
  const check = jest
    .fn()
    .mockResolvedValue({ outcome: 'COINCIDE', mismatches: [], reason: null });
  const registry = { source: 'refeps', check } as unknown as LicenseRegistry;
  const service = new LicenseCheckService(
    prisma as unknown as PrismaService,
    registry,
  );

  const pro: string = randomUUID();
  const other: string = randomUUID();
  const ids = [pro, other];

  beforeAll(async () => {
    await prisma.profile.createMany({
      data: ids.map((id) => ({
        id,
        email: `pro-${id}@test.local`,
        role: 'PROFESIONAL' as const,
      })),
    });
    for (const id of ids) {
      await prisma.professional.create({
        data: {
          profile_id: id,
          first_name: 'Test',
          last_name: 'Refeps',
          license_number: `MP-${id.slice(0, 8)}`,
          dni: '30123456',
        },
      });
    }
  });

  afterEach(async () => {
    await prisma.auditLog.deleteMany({ where: { resource_id: { in: ids } } });
    check.mockClear();
  });

  afterAll(async () => {
    await prisma.professional.deleteMany({
      where: { profile_id: { in: ids } },
    });
    await prisma.profile.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  function log(resourceId: string, at: string, metadata: object) {
    return {
      action: LICENSE_REGISTRY_CHECK,
      resource_type: 'professionals',
      resource_id: resourceId,
      metadata,
      created_at: new Date(at),
    };
  }

  it('test_should_return_only_latest_check_per_professional_given_history', async () => {
    // De a una y en orden: si el trigger de ENG-145 está instalado (lo pone
    // `audit-server-time` en la base compartida), pisa `created_at` con `now()`
    // y las filas de un `createMany` quedarían empatadas.
    const history = [
      log(pro, '2026-12-01T12:00:00Z', {
        outcome: 'NO_DISPONIBLE',
        mismatches: [],
        reason: 'TIMEOUT',
      }),
      log(pro, '2026-12-08T12:00:00Z', {
        outcome: 'COINCIDE',
        mismatches: [],
        reason: null,
      }),
      log(other, '2026-12-05T12:00:00Z', {
        outcome: 'NO_FIGURA',
        mismatches: [],
        reason: null,
      }),
    ];
    for (const data of history) await prisma.auditLog.create({ data });

    const latest = await service.latest(ids);

    expect(latest.size).toBe(2);
    expect(latest.get(pro)).toMatchObject({ outcome: 'COINCIDE' });
    expect(latest.get(other)).toMatchObject({ outcome: 'NO_FIGURA' });
  });

  it('test_should_skip_registry_given_registration_daily_cap_reached', async () => {
    const now = new Date();
    await prisma.auditLog.createMany({
      data: Array.from({ length: REGISTRATION_CHECKS_PER_DAY }, () =>
        log(other, now.toISOString(), {
          trigger: 'REGISTRO',
          outcome: 'COINCIDE',
          mismatches: [],
          reason: null,
        }),
      ),
    });

    service.checkInBackground(pro, now);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(check).not.toHaveBeenCalled();
  });

  it('test_should_not_count_other_triggers_given_registration_cap', async () => {
    const now = new Date();
    await prisma.auditLog.createMany({
      data: Array.from({ length: REGISTRATION_CHECKS_PER_DAY }, () =>
        log(other, now.toISOString(), {
          trigger: 'JOB',
          outcome: 'COINCIDE',
          mismatches: [],
          reason: null,
        }),
      ),
    });

    service.checkInBackground(pro, now);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(check).toHaveBeenCalledTimes(1);
  });
});
