import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { App } from 'supertest/types';
import { Prisma } from './../generated/prisma/client';
import { AppModule } from './../src/app.module';
import { legalAcceptedPrismaMock } from './legal-accepted.mock';
import { PrismaService } from './../src/prisma/prisma.service';
import { SupabaseService } from './../src/supabase/supabase.service';
import { clearAccessCache } from '../src/auth/guards/access-cache';

const ISSUER = 'https://project-ref.supabase.co/auth/v1';
const SUB = '11111111-1111-4111-8111-111111111111';
const SETTINGS_ROW = {
  id: 1,
  commission_first_percent: new Prisma.Decimal(10),
  commission_followup_percent: new Prisma.Decimal(5),
  debt_recovery_cap_percent: new Prisma.Decimal(50),
  debt_delist_days: 30,
  updated_at: new Date('2026-12-01T12:00:00Z'),
};

/** ENG-240 — `/admin` solo para el rol ADMINISTRADOR, leído de `profiles`. */
describe('Administración (e2e)', () => {
  let app: INestApplication<App>;
  let publicKey: CryptoKey;
  let privateKey: CryptoKey;
  const findUnique = jest.fn();
  const professionalFindMany = jest.fn();
  const professionalUpdateMany = jest.fn();
  const professionalCount = jest.fn();
  const auditCreate = jest.fn();
  const settingsFindUnique = jest.fn();
  const settingsUpdate = jest.fn();

  beforeAll(async () => {
    ({ publicKey, privateKey } = await generateKeyPair('ES256'));
  });

  beforeEach(async () => {
    // ENG-298: cada caso arma su usuario; que no herede el rol ni la aceptación.
    clearAccessCache();
    findUnique.mockReset();
    professionalFindMany.mockReset().mockResolvedValue([]);
    professionalUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    professionalCount.mockReset().mockResolvedValue(0);
    auditCreate.mockReset().mockResolvedValue({});
    settingsFindUnique.mockReset().mockResolvedValue(SETTINGS_ROW);
    settingsUpdate
      .mockReset()
      .mockImplementation(({ data }: { data: object }) =>
        Promise.resolve({ ...SETTINGS_ROW, ...data }),
      );
    const prismaMock = {
      ...legalAcceptedPrismaMock(),
      profile: { findUnique },
      professional: {
        findMany: professionalFindMany,
        updateMany: professionalUpdateMany,
        findUnique: jest.fn(),
        count: professionalCount,
      },
      auditLog: {
        create: auditCreate,
        findMany: jest.fn().mockResolvedValue([]),
      },
      platformSettings: {
        findUnique: settingsFindUnique,
        update: settingsUpdate,
      },
      // `SELECT … FOR UPDATE` de la fila de `platform_settings` (ENG-258).
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
      $transaction: (cb: (tx: unknown) => unknown) => cb(prismaMock),
    };
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(SupabaseService)
      .useValue({
        getClient: () => ({ auth: {} }),
        getJWKS: () => publicKey,
        getIssuer: () => ISSUER,
      })
      .overrideProvider(PrismaService)
      .useValue(prismaMock)
      .compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  function signToken(extraClaims: Record<string, unknown> = {}) {
    return new SignJWT({
      email: 'admin@test.com',
      role: 'authenticated',
      aal: 'aal2',
      ...extraClaims,
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setSubject(SUB)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  /** El guard lee `role`; el service, `email`. */
  const perfil = (role: string) => ({
    id: SUB,
    email: 'admin@test.com',
    role,
    deleted_at: null,
  });

  it('test_should_allow_admin_given_admin_role_in_profiles', async () => {
    findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

    const res = await request(app.getHttpServer())
      .get('/admin/me')
      .set('Authorization', `Bearer ${await signToken()}`)
      .expect(200);

    expect(res.body).toEqual({
      id: SUB,
      email: 'admin@test.com',
      role: 'ADMINISTRADOR',
    });
  });

  it.each(['PACIENTE', 'PROFESIONAL'])(
    'test_should_return_403_given_non_admin_on_admin_endpoint (%s)',
    async (role) => {
      findUnique.mockResolvedValue(perfil(role));

      await request(app.getHttpServer())
        .get('/admin/me')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(403);
    },
  );

  it('el rol del token no cuenta: un paciente con ADMINISTRADOR en el metadata da 403', async () => {
    findUnique.mockResolvedValue(perfil('PACIENTE'));
    const token = await signToken({
      user_metadata: { role: 'ADMINISTRADOR' },
      role: 'ADMINISTRADOR',
    });

    await request(app.getHttpServer())
      .get('/admin/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
  });

  describe('matrículas (ENG-192)', () => {
    const PRO = '22222222-2222-4222-8222-222222222222';

    it('el administrador ve la cola de pendientes', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .get('/admin/professionals/licenses')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(200)
        .expect([]);
      expect(professionalFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'PENDIENTE_VALIDACION_MATRICULA',
          }),
        }),
      );
    });

    it('un estado que no es de la cola da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .get('/admin/professionals/licenses?status=SUSPENDIDO')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(400);
    });

    it('rechazar sin motivo da 400 y no toca nada', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .patch(`/admin/professionals/${PRO}/license`)
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ decision: 'RECHAZADO' })
        .expect(400);
      expect(professionalUpdateMany).not.toHaveBeenCalled();
    });

    it('validar responde el estado nuevo y queda auditado', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .patch(`/admin/professionals/${PRO}/license`)
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ decision: 'VALIDADO' })
        .expect(200)
        .expect({ id: PRO, status: 'VALIDADO' });
      expect(auditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actor_id: SUB,
          action: 'PROFESSIONAL_LICENSE_VALIDATED',
        }),
      });
    });

    it('un profesional no puede validarse a sí mismo: 403', async () => {
      findUnique.mockResolvedValue(perfil('PROFESIONAL'));

      await request(app.getHttpServer())
        .patch(`/admin/professionals/${PRO}/license`)
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ decision: 'VALIDADO' })
        .expect(403);
      expect(professionalUpdateMany).not.toHaveBeenCalled();
    });

    it('un id que no es UUID da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .patch('/admin/professionals/no-es-un-id/license')
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ decision: 'VALIDADO' })
        .expect(400);
    });
  });

  describe('profesionales y suspensión (ENG-241)', () => {
    const PRO = '22222222-2222-4222-8222-222222222222';

    it('el listado responde la página, y "licenses" no se confunde con un id', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));
      professionalCount.mockResolvedValue(0);

      await request(app.getHttpServer())
        .get('/admin/professionals?status=SUSPENDIDO&q=ana&page=1')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(200)
        .expect({ items: [], total: 0, page: 1, pageSize: 20 });
      await request(app.getHttpServer())
        .get('/admin/professionals/licenses')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(200);
    });

    it('una página que no es un número da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .get('/admin/professionals?page=cero')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(400);
    });

    it('suspender sin motivo da 400 y no toca nada', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .patch(`/admin/professionals/${PRO}/suspension`)
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ reason: 'corto' })
        .expect(400);
      expect(professionalUpdateMany).not.toHaveBeenCalled();
    });

    it('un paciente no puede suspender ni ver el listado: 403', async () => {
      findUnique.mockResolvedValue(perfil('PACIENTE'));
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/admin/professionals')
        .set('Authorization', `Bearer ${token}`)
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/admin/professionals/${PRO}/suspension`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'Un motivo cualquiera de prueba.' })
        .expect(403);
      expect(professionalUpdateMany).not.toHaveBeenCalled();
    });
  });

  describe('deudas de profesionales (ENG-210)', () => {
    const DEBT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    it('saldar sin nota da 400 y no toca nada', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .post(`/admin/debts/${DEBT}/settlement`)
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ note: 'x' })
        .expect(400);
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it('un id que no es UUID da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .post('/admin/debts/no-es-uuid/settlement')
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ note: 'Transferencia del 05/12' })
        .expect(400);
    });

    it('un profesional no ve ni salda deudas: 403', async () => {
      findUnique.mockResolvedValue(perfil('PROFESIONAL'));
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/admin/debts')
        .set('Authorization', `Bearer ${token}`)
        .expect(403);
      await request(app.getHttpServer())
        .post(`/admin/debts/${DEBT}/settlement`)
        .set('Authorization', `Bearer ${token}`)
        .send({ note: 'Transferencia del 05/12' })
        .expect(403);
      expect(auditCreate).not.toHaveBeenCalled();
    });
  });

  describe('reembolsos para devolver a mano (ENG-261)', () => {
    const REFUND = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    it('sin sesión: 401', async () => {
      await request(app.getHttpServer())
        .get('/admin/manual-refunds')
        .expect(401);
      await request(app.getHttpServer())
        .post(`/admin/manual-refunds/${REFUND}/returned`)
        .send({ note: 'Transferencia del 14/12' })
        .expect(401);
    });

    it.each(['PACIENTE', 'PROFESIONAL'])(
      'test_should_return_403_given_non_admin_user (%s)',
      async (role) => {
        findUnique.mockResolvedValue(perfil(role));
        const token = await signToken();

        await request(app.getHttpServer())
          .get('/admin/manual-refunds')
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
        await request(app.getHttpServer())
          .post(`/admin/manual-refunds/${REFUND}/returned`)
          .set('Authorization', `Bearer ${token}`)
          .send({ note: 'Transferencia del 14/12' })
          .expect(403);
        expect(auditCreate).not.toHaveBeenCalled();
      },
    );

    it('marcar sin nota da 400 y no toca nada', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .post(`/admin/manual-refunds/${REFUND}/returned`)
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ note: 'x' })
        .expect(400);
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it('un id que no es UUID da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .post('/admin/manual-refunds/no-es-uuid/returned')
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ note: 'Transferencia del 14/12' })
        .expect(400);
    });
  });

  describe('recaudación por profesional (ENG-251)', () => {
    it.each(['PACIENTE', 'PROFESIONAL'])(
      'test_should_return_403_given_non_admin_user (%s)',
      async (role) => {
        findUnique.mockResolvedValue(perfil(role));
        const token = await signToken();

        await request(app.getHttpServer())
          .get('/admin/earnings')
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
        await request(app.getHttpServer())
          .get('/admin/earnings/export')
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
      },
    );

    it('un período inválido da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .get('/admin/earnings?from=no-es-fecha')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(400);
    });
  });

  describe('conciliación con MercadoPago (ENG-254)', () => {
    it.each(['PACIENTE', 'PROFESIONAL'])(
      'un %s no ve las diferencias: 403',
      async (role) => {
        findUnique.mockResolvedValue(perfil(role));

        await request(app.getHttpServer())
          .get('/admin/reconciliation-issues')
          .set('Authorization', `Bearer ${await signToken()}`)
          .expect(403);
      },
    );

    it('sin sesión: 401', async () => {
      await request(app.getHttpServer())
        .get('/admin/reconciliation-issues')
        .expect(401);
    });
  });

  describe('panel de plataforma (ENG-195)', () => {
    it('un profesional no ve las métricas de la plataforma: 403', async () => {
      findUnique.mockResolvedValue(perfil('PROFESIONAL'));

      await request(app.getHttpServer())
        .get('/admin/stats')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(403);
    });

    it('una fecha con otro formato da 400', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      await request(app.getHttpServer())
        .get('/admin/stats?from=01/09/2026')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(400);
    });
  });

  describe('comisiones y reglas de deuda (ENG-258)', () => {
    it('test_should_update_settings_and_audit_given_admin', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));
      const token = await signToken();

      const current = await request(app.getHttpServer())
        .get('/admin/settings')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(current.body).toEqual({
        commissionFirstPercent: 10,
        commissionFollowupPercent: 5,
        debtRecoveryCapPercent: 50,
        debtDelistDays: 30,
        updatedAt: '2026-12-01T12:00:00.000Z',
      });

      const res = await request(app.getHttpServer())
        .patch('/admin/settings')
        .set('Authorization', `Bearer ${token}`)
        .send({ commissionFirstPercent: 12.5, debtDelistDays: 45 })
        .expect(200);

      expect(res.body).toMatchObject({
        commissionFirstPercent: 12.5,
        commissionFollowupPercent: 5,
        debtRecoveryCapPercent: 50,
        debtDelistDays: 45,
      });
      expect(auditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actor_id: SUB,
          action: 'PLATFORM_SETTINGS_UPDATED',
          resource_type: 'platform_settings',
          metadata: {
            before: {
              commissionFirstPercent: 10,
              commissionFollowupPercent: 5,
              debtRecoveryCapPercent: 50,
              debtDelistDays: 30,
            },
            after: {
              commissionFirstPercent: 12.5,
              commissionFollowupPercent: 5,
              debtRecoveryCapPercent: 50,
              debtDelistDays: 45,
            },
          },
        }),
      });
    });

    it.each(['PACIENTE', 'PROFESIONAL'])(
      'test_should_return_403_given_non_admin (%s)',
      async (role) => {
        findUnique.mockResolvedValue(perfil(role));
        const token = await signToken();

        await request(app.getHttpServer())
          .get('/admin/settings')
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
        await request(app.getHttpServer())
          .patch('/admin/settings')
          .set('Authorization', `Bearer ${token}`)
          .send({ commissionFirstPercent: 1 })
          .expect(403);
        expect(settingsUpdate).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
      },
    );

    it('test_should_return_400_given_percent_out_of_range', async () => {
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      const res = await request(app.getHttpServer())
        .patch('/admin/settings')
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ commissionFirstPercent: 51, debtDelistDays: 0 })
        .expect(400);

      expect(res.body.message).toEqual(
        expect.arrayContaining([
          'La comisión de la primera consulta no puede ser mayor a 50 %.',
          'Los días hasta la baja no pueden ser menos de 1.',
        ]),
      );
      expect(settingsUpdate).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it('test_should_return_400_given_zero_debt_recovery_cap', async () => {
      // La base exige `debt_recovery_cap_percent > 0`: sin esto daría 500.
      findUnique.mockResolvedValue(perfil('ADMINISTRADOR'));

      const res = await request(app.getHttpServer())
        .patch('/admin/settings')
        .set('Authorization', `Bearer ${await signToken()}`)
        .send({ debtRecoveryCapPercent: 0 })
        .expect(400);

      expect(res.body.message).toEqual([
        'El tope de recupero de deuda tiene que ser mayor a 0 % (mínimo 0,01 %).',
      ]);
      expect(settingsUpdate).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });
  });

  it('sin sesión da 401 y no mira la base', async () => {
    await request(app.getHttpServer()).get('/admin/me').expect(401);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
