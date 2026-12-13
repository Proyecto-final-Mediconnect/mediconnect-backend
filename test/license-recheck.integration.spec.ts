import { PrismaClient } from '../generated/prisma';
import {
  LICENSE_REGISTRY_CHECK,
  LicenseCheckService,
} from '../src/admin/license-registry/license-check.service';
import {
  LICENSE_REVIEW_FLAGGED,
  LicenseRecheckService,
} from '../src/admin/license-registry/license-recheck.service';
import { LicenseRegistry } from '../src/admin/license-registry/license-registry';
import type { PrismaService } from '../src/prisma/prisma.service';

/**
 * La reverificación semanal (ENG-245) contra Postgres de verdad: lo que un mock
 * no prueba es el SQL de a quién le toca (`left join lateral`), la última marca
 * por profesional (`distinct on`) y el filtro JSON (`metadata.outcome`).
 *
 * Nada depende de fechas puestas a mano: el trigger de ENG-145 puede pisar
 * `created_at` con `now()` en la base compartida.
 */
describe('Reverificación de matrículas (integration)', () => {
  const prisma = new PrismaClient();
  const registry = {
    source: 'refeps',
    enabled: true,
    check: jest.fn(),
  } as unknown as LicenseRegistry;
  const checks = new LicenseCheckService(
    prisma as unknown as PrismaService,
    registry,
  );
  const service = new LicenseRecheckService(
    prisma as unknown as PrismaService,
    registry,
    checks,
  );

  // Ids que ordenan primero: `due()` devuelve de a 5 sobre toda la base.
  const id = (n: number) => `00000000-0000-4000-8000-0000000245${n}0`;
  const nunca = id(1);
  const sinCuota = id(2);
  const reciente = id(3);
  const sinDni = id(4);
  const pendiente = id(5);
  const ids = [nunca, sinCuota, reciente, sinDni, pendiente];

  beforeAll(async () => {
    await prisma.profile.createMany({
      data: ids.map((pid) => ({
        id: pid,
        email: `recheck-${pid}@test.local`,
        role: 'PROFESIONAL' as const,
      })),
    });
    for (const pid of ids) {
      await prisma.professional.create({
        data: {
          profile_id: pid,
          first_name: 'Test',
          last_name: 'Recheck',
          license_number: `MP-${pid.slice(-6)}`,
          dni: pid === sinDni ? null : '30123456',
          status:
            pid === pendiente ? 'PENDIENTE_VALIDACION_MATRICULA' : 'VALIDADO',
        },
      });
    }
  });

  afterEach(async () => {
    await prisma.auditLog.deleteMany({ where: { resource_id: { in: ids } } });
  });

  afterAll(async () => {
    await prisma.professional.deleteMany({
      where: { profile_id: { in: ids } },
    });
    await prisma.profile.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  function checkLog(resourceId: string, metadata: object) {
    return prisma.auditLog.create({
      data: {
        action: LICENSE_REGISTRY_CHECK,
        resource_type: 'professionals',
        resource_id: resourceId,
        metadata,
      },
    });
  }

  it('test_should_pick_validated_with_dni_not_checked_this_week', async () => {
    await checkLog(reciente, { outcome: 'COINCIDE', mismatches: [] });
    // Sin cuota no cuenta como consultado: le vuelve a tocar.
    await checkLog(sinCuota, {
      outcome: 'NO_DISPONIBLE',
      mismatches: [],
      reason: 'CUOTA',
    });

    const due = await (
      service as unknown as { due(now: Date): Promise<string[]> }
    ).due(new Date());

    expect(due).toEqual(expect.arrayContaining([nunca, sinCuota]));
    expect(due).not.toContain(reciente);
    expect(due).not.toContain(sinDni);
    expect(due).not.toContain(pendiente);
  });

  it('test_should_keep_dismissal_given_same_difference_next_week', async () => {
    await checkLog(nunca, {
      outcome: 'NO_COINCIDE',
      mismatches: ['NO_HABILITADA'],
    });
    await prisma.auditLog.create({
      data: {
        action: LICENSE_REVIEW_FLAGGED,
        resource_type: 'professionals',
        resource_id: nunca,
        metadata: {
          outcome: 'NO_COINCIDE',
          mismatches: ['NO_HABILITADA'],
          signature: 'NO_COINCIDE:NO_HABILITADA',
        },
      },
    });

    const pending = (await service.pendingReviews()).map((r) => r.id);
    expect(pending).toContain(nunca);

    await service.dismiss(nunca, nunca);
    expect((await service.pendingReviews()).map((r) => r.id)).not.toContain(
      nunca,
    );

    // A la semana, el mismo resultado no la vuelve a marcar.
    const flagIfNew = (
      service as unknown as {
        flagIfNew(id: string, r: object, at: Date): Promise<boolean>;
      }
    ).flagIfNew.bind(service);
    await expect(
      flagIfNew(
        nunca,
        { outcome: 'NO_COINCIDE', mismatches: ['NO_HABILITADA'] },
        new Date(),
      ),
    ).resolves.toBe(false);
    expect((await service.pendingReviews()).map((r) => r.id)).not.toContain(
      nunca,
    );
  });

  it('test_should_resolve_flag_given_later_matching_check', async () => {
    await prisma.auditLog.create({
      data: {
        action: LICENSE_REVIEW_FLAGGED,
        resource_type: 'professionals',
        resource_id: reciente,
        metadata: { outcome: 'NO_FIGURA', mismatches: [] },
      },
    });
    expect((await service.pendingReviews()).map((r) => r.id)).toContain(
      reciente,
    );

    await checkLog(reciente, { outcome: 'COINCIDE', mismatches: [] });

    expect((await service.pendingReviews()).map((r) => r.id)).not.toContain(
      reciente,
    );
  });
});
