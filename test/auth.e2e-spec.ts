import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { generateKeyPair } from 'jose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { SupabaseService } from './../src/supabase/supabase.service';
import { LEGAL_VERSION } from './../src/legal/legal';
import { LegalEnforcement } from './../src/legal/legal-enforcement';

const ISSUER = 'https://project-ref.supabase.co/auth/v1';

describe('Auth registro (e2e)', () => {
  let app: INestApplication<App>;
  const signUp = jest.fn();
  const signInWithPassword = jest.fn();
  const refreshSession = jest.fn();
  const resetPasswordForEmail = jest.fn();
  const verifyOtp = jest.fn();
  const updateUser = jest.fn();
  const signOut = jest.fn();
  let publicKey: CryptoKey;

  const valid = {
    email: 'nuevo@test.com',
    password: 'Password1',
    passwordConfirmation: 'Password1',
    acceptedLegalVersion: LEGAL_VERSION,
  };

  beforeAll(async () => {
    ({ publicKey } = await generateKeyPair('ES256'));
  });

  const createMany = jest.fn();
  const auditCreate = jest.fn();

  beforeEach(async () => {
    signUp.mockReset();
    signInWithPassword.mockReset();
    refreshSession.mockReset();
    createMany.mockReset().mockResolvedValue({ count: 1 });
    auditCreate.mockReset().mockResolvedValue({});
    resetPasswordForEmail.mockReset();
    verifyOtp.mockReset();
    updateUser.mockReset();
    signOut.mockReset().mockResolvedValue({ error: null });
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Reemplazamos Supabase por un mock: el e2e prueba el stack HTTP
      // (routing + ValidationPipe + controller + service) sin llamar afuera.
      // getJWKS/getIssuer devuelven una clave local para que JwtAuthGuard
      // verifique tokens firmados en el test, sin red.
      .overrideProvider(SupabaseService)
      .useValue({
        getClient: () => ({
          auth: {
            signUp,
            signInWithPassword,
            refreshSession,
            resetPasswordForEmail,
          },
        }),
        createSessionClient: () => ({
          auth: { verifyOtp, updateUser, signOut },
        }),
        getJWKS: () => publicKey,
        getIssuer: () => ISSUER,
      })
      // Auth no usa Prisma, pero el PrismaModule global intentaría conectar a la
      // base real en onModuleInit: lo reemplazamos por un stub sin lifecycle.
      .overrideProvider(PrismaService)
      .useValue({
        legalAcceptance: { createMany },
        auditLog: { create: auditCreate },
      })
      // Este spec prueba el contrato con la aceptación EXIGIDA, que es el
      // estado final de ENG-140. En producción arranca apagada para poder
      // desplegar el backend antes que la web; el caso apagado está cubierto en
      // `auth.service.spec.ts` y en `legal-accepted.e2e-spec.ts`. Ver
      // `src/legal/legal-enforcement.ts`.
      .overrideProvider(LegalEnforcement)
      .useValue({ isEnabled: () => true })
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

  it('201 con datos válidos (usuario nuevo)', () => {
    signUp.mockResolvedValue({
      data: { user: { identities: [{ id: 'x' }] } },
      error: null,
    });
    return request(app.getHttpServer())
      .post('/auth/register')
      .send(valid)
      .expect(201)
      .expect((res) => {
        expect(res.body.message).toContain('Revisá tu email');
      });
  });

  it('guarda la aceptación con la IP real del cliente y el user-agent (ENG-140)', async () => {
    signUp.mockResolvedValue({
      data: { user: { id: 'nuevo-id', identities: [{ id: 'x' }] } },
      error: null,
    });

    await request(app.getHttpServer())
      .post('/auth/register')
      .set('CF-Connecting-IP', '203.0.113.7')
      .set('X-Forwarded-For', '198.51.100.1')
      .set('User-Agent', 'MediConnectTest/1.0')
      .send(valid)
      .expect(201);

    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          profile_id: 'nuevo-id',
          version: LEGAL_VERSION,
          source: 'REGISTER',
          ip: '203.0.113.7',
          user_agent: 'MediConnectTest/1.0',
        },
      ],
      skipDuplicates: true,
    });
  });

  it('201 con email ya existente y devuelve el mismo mensaje genérico', () => {
    signUp.mockResolvedValue({
      data: { user: { identities: [] } },
      error: null,
    });
    return request(app.getHttpServer())
      .post('/auth/register')
      .send(valid)
      .expect(201)
      .expect((res) => {
        expect(res.body.message).toContain('Revisá tu email');
      });
  });

  it('400 sin aceptar los términos y el consentimiento (ENG-140)', () => {
    const sinAceptar: Record<string, unknown> = { ...valid };
    delete sinAceptar.acceptedLegalVersion;
    return request(app.getHttpServer())
      .post('/auth/register')
      .send(sinAceptar)
      .expect(400)
      .expect((res) => {
        expect(JSON.stringify(res.body.message)).toContain('consentimiento');
        expect(signUp).not.toHaveBeenCalled();
      });
  });

  it('400 con una versión vieja de los textos legales (ENG-140)', () => {
    return request(app.getHttpServer())
      .post('/auth/register')
      .send({ ...valid, acceptedLegalVersion: '2020-01-01' })
      .expect(400);
  });

  it('400 con contraseña débil', () => {
    return request(app.getHttpServer())
      .post('/auth/register')
      .send({ ...valid, password: 'abc', passwordConfirmation: 'abc' })
      .expect(400);
  });

  it('400 cuando las contraseñas no coinciden', () => {
    return request(app.getHttpServer())
      .post('/auth/register')
      .send({ ...valid, passwordConfirmation: 'Otra1234' })
      .expect(400);
  });

  it('400 ante un campo desconocido (whitelist)', () => {
    return request(app.getHttpServer())
      .post('/auth/register')
      .send({ ...valid, isAdmin: true })
      .expect(400);
  });

  const creds = { email: 'user@test.com', password: 'Password1' };

  it('200 login OK setea cookie httpOnly y devuelve el usuario (sin tokens en el body)', () => {
    signInWithPassword.mockResolvedValue({
      data: {
        session: { access_token: 'acc', refresh_token: 'ref' },
        user: { id: 'uid', email: creds.email },
      },
      error: null,
    });
    return request(app.getHttpServer())
      .post('/auth/login')
      .send(creds)
      .expect(200)
      .expect('set-cookie', /sb-access-token=.*HttpOnly/i)
      .expect((res) => {
        expect(res.body.user.email).toBe(creds.email);
        expect(res.body.accessToken).toBeUndefined();
        expect(res.body.refreshToken).toBeUndefined();
      });
  });

  /**
   * Los atributos de la cookie son lo único que separa una sesión que funciona
   * de una que el navegador descarta en silencio, y el caso que importa
   * —producción— no se puede reproducir en desarrollo: la web y la API son
   * hosts distintos bajo `onrender.com`, que está en la Public Suffix List, así
   * que el request es cross-site. Con `SameSite=Lax` el browser tira la cookie,
   * el login devuelve 200 igual y el `GET /me` siguiente responde 401.
   *
   * Se falsea `NODE_ENV` porque `sessionCookieOptions()` lo lee en cada request,
   * no al arrancar el módulo.
   */
  describe('atributos de la cookie de sesión', () => {
    const originalNodeEnv = process.env.NODE_ENV;

    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
    });

    function loginOk() {
      signInWithPassword.mockResolvedValue({
        data: {
          session: { access_token: 'acc', refresh_token: 'ref' },
          user: { id: 'uid', email: creds.email },
        },
        error: null,
      });
      return request(app.getHttpServer()).post('/auth/login').send(creds);
    }

    it('en producción usa SameSite=None con Secure, para que sobreviva cross-site', async () => {
      process.env.NODE_ENV = 'production';

      const res = await loginOk().expect(200);
      const cookies = res.headers['set-cookie'] as unknown as string[];

      for (const name of ['sb-access-token', 'sb-refresh-token']) {
        const cookie = cookies.find((c) => c.startsWith(`${name}=`));
        expect(cookie).toBeDefined();
        expect(cookie).toMatch(/SameSite=None/i);
        // `None` sin `Secure` lo rechaza el navegador: van siempre juntos.
        expect(cookie).toMatch(/Secure/i);
        expect(cookie).toMatch(/HttpOnly/i);
      }
    });

    it('en desarrollo se queda en SameSite=Lax y sin Secure', async () => {
      process.env.NODE_ENV = 'development';

      const res = await loginOk().expect(200);
      const cookies = res.headers['set-cookie'] as unknown as string[];
      const cookie = cookies.find((c) => c.startsWith('sb-access-token='));

      // localhost:5173 -> localhost:3000 es same-site: `None` no aportaría nada
      // y `Secure` haría que el browser descarte la cookie sobre http.
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).not.toMatch(/Secure/i);
    });

    it('el logout limpia con los mismos atributos que el login', async () => {
      process.env.NODE_ENV = 'production';

      const res = await request(app.getHttpServer())
        .post('/auth/logout')
        .expect(200);
      const cookies = res.headers['set-cookie'] as unknown as string[];
      const cookie = cookies.find((c) => c.startsWith('sb-access-token='));

      // `clearCookie` solo borra si los atributos coinciden con los del `Set-Cookie`
      // original; si divergen, la sesión queda viva en el navegador.
      expect(cookie).toMatch(/SameSite=None/i);
      expect(cookie).toMatch(/Secure/i);
    });
  });

  it('401 login con credenciales inválidas', () => {
    signInWithPassword.mockResolvedValue({
      data: {},
      error: { code: 'invalid_credentials', status: 400, message: 'invalid' },
    });
    return request(app.getHttpServer())
      .post('/auth/login')
      .send(creds)
      .expect(401);
  });

  it('401 login con email sin confirmar (mismo mensaje genérico)', () => {
    signInWithPassword.mockResolvedValue({
      data: {},
      error: {
        code: 'email_not_confirmed',
        status: 400,
        message: 'not confirmed',
      },
    });
    return request(app.getHttpServer())
      .post('/auth/login')
      .send(creds)
      .expect(401);
  });

  it('200 POST /auth/logout limpia las cookies de sesión', () => {
    return request(app.getHttpServer())
      .post('/auth/logout')
      .expect(200)
      .expect((res) => {
        const setCookie = res.headers['set-cookie'] as unknown as string[];
        expect(
          setCookie.some((c) => /sb-access-token=;.*Expires/i.test(c)),
        ).toBe(true);
        expect(
          setCookie.some((c) => /sb-refresh-token=;.*Expires/i.test(c)),
        ).toBe(true);
      });
  });

  it('200 POST /auth/refresh rota ambas cookies y no expone tokens en el body', () => {
    refreshSession.mockResolvedValue({
      data: {
        session: { access_token: 'new-acc', refresh_token: 'new-ref' },
        user: { id: 'uid', email: creds.email },
      },
      error: null,
    });

    return request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', ['sb-refresh-token=old-ref'])
      .expect(200)
      .expect((res) => {
        expect(refreshSession).toHaveBeenCalledWith({
          refresh_token: 'old-ref',
        });
        expect(res.body.user.email).toBe(creds.email);
        expect(res.body.accessToken).toBeUndefined();
        expect(res.body.refreshToken).toBeUndefined();
        const setCookie = res.headers['set-cookie'] as unknown as string[];
        expect(
          setCookie.some((c) => c.startsWith('sb-access-token=new-acc')),
        ).toBe(true);
        expect(
          setCookie.some((c) => c.startsWith('sb-refresh-token=new-ref')),
        ).toBe(true);
      });
  });

  it('401 POST /auth/refresh sin cookie de refresh token', () => {
    return request(app.getHttpServer()).post('/auth/refresh').expect(401);
  });

  it('401 POST /auth/refresh con refresh token inválido/ya usado, y limpia las cookies', () => {
    refreshSession.mockResolvedValue({
      data: {},
      error: { status: 400, message: 'Invalid Refresh Token' },
    });

    return request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', ['sb-refresh-token=token-viejo'])
      .expect(401)
      .expect((res) => {
        const setCookie = res.headers['set-cookie'] as unknown as string[];
        expect(
          setCookie.some((c) => /sb-access-token=;.*Expires/i.test(c)),
        ).toBe(true);
        expect(
          setCookie.some((c) => /sb-refresh-token=;.*Expires/i.test(c)),
        ).toBe(true);
      });
  });

  it('503 POST /auth/refresh con rate limit, sin limpiar las cookies', () => {
    refreshSession.mockResolvedValue({
      data: {},
      error: { status: 429, message: 'rate limit' },
    });

    return request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', ['sb-refresh-token=ref'])
      .expect(503)
      .expect((res) => {
        const setCookie = res.headers['set-cookie'] as unknown as
          | string[]
          | undefined;
        expect(setCookie).toBeUndefined();
      });
  });

  it('429 tras superar el límite de POST /auth/refresh (mitigación: Supabase no rechaza el reuso, ver docs/security)', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app.getHttpServer()).post('/auth/refresh');
    }

    return request(app.getHttpServer()).post('/auth/refresh').expect(429);
  });

  // ENG-84: en producción todos los requests llegan desde la IP de salida de
  // Cloudflare. Si el límite se contara por esa IP, el cupo de 5 sería de toda
  // la región y no de cada usuario.
  it('el límite es por cliente (CF-Connecting-IP): otro usuario no hereda el 429', async () => {
    const server = app.getHttpServer();
    for (let i = 0; i < 5; i++) {
      await request(server)
        .post('/auth/refresh')
        .set('CF-Connecting-IP', '190.12.34.56');
    }

    await request(server)
      .post('/auth/refresh')
      .set('CF-Connecting-IP', '190.12.34.56')
      .expect(429);

    const otroUsuario = await request(server)
      .post('/auth/refresh')
      .set('CF-Connecting-IP', '181.45.67.89');
    expect(otroUsuario.status).not.toBe(429);
  });

  // Cubre que el guard no lea X-Forwarded-For por su cuenta, nada más. Este app
  // no monta `trust proxy` como main.ts, así que `req.ip` es siempre el
  // loopback y el header no llega a influir: el ThrottlerGuard anterior también
  // pasaría. Que en producción un X-Forwarded-For armado no mueva `req.ip`
  // depende del proxy de Render, que acá no existe para reproducirlo.
  it('el guard no lee X-Forwarded-For para identificar al cliente', async () => {
    const server = app.getHttpServer();
    for (let i = 0; i < 5; i++) {
      await request(server)
        .post('/auth/refresh')
        .set('X-Forwarded-For', `10.0.0.${i}`);
    }

    return request(server)
      .post('/auth/refresh')
      .set('X-Forwarded-For', '10.0.0.99')
      .expect(429);
  });

  describe('recuperar contraseña (ENG-142)', () => {
    const reset = {
      tokenHash: 'hash-del-mail',
      password: 'NuevaClave1',
      passwordConfirmation: 'NuevaClave1',
    };

    it('200 POST /auth/password/forgot con el mensaje genérico', async () => {
      resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });

      const res = await request(app.getHttpServer())
        .post('/auth/password/forgot')
        .send({ email: 'a@test.com' })
        .expect(200);

      expect(res.body).toEqual({
        message: expect.stringMatching(
          /Si hay una cuenta con ese email/,
        ) as string,
      });
    }, 10_000); // el endpoint tarda al menos 3 s (ENG-146)

    it('400 POST /auth/password/forgot con un email inválido', () => {
      return request(app.getHttpServer())
        .post('/auth/password/forgot')
        .send({ email: 'no-es-un-email' })
        .expect(400);
    });

    it('429 al pedir más de 3 enlaces por minuto desde la misma IP', async () => {
      resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
      const server = app.getHttpServer();
      for (let i = 0; i < 3; i++) {
        await request(server)
          .post('/auth/password/forgot')
          .send({ email: 'a@test.com' })
          .expect(200);
      }

      return request(server)
        .post('/auth/password/forgot')
        .send({ email: 'a@test.com' })
        .expect(429);
    }, 20_000); // 3 pedidos de al menos 3 s cada uno (ENG-146)

    it('200 POST /auth/password/reset cambia la contraseña y no setea cookies de sesión', async () => {
      verifyOtp.mockResolvedValue({
        data: { session: { access_token: 't' }, user: { id: 'u1' } },
        error: null,
      });
      updateUser.mockResolvedValue({ data: { user: {} }, error: null });

      const res = await request(app.getHttpServer())
        .post('/auth/password/reset')
        .send(reset)
        .expect(200);

      expect(res.headers['set-cookie']).toBeUndefined();
      expect(signOut).toHaveBeenCalledWith({ scope: 'global' });
    });

    it('400 POST /auth/password/reset con una contraseña débil, sin llamar a Supabase', async () => {
      await request(app.getHttpServer())
        .post('/auth/password/reset')
        .send({ ...reset, password: 'debil', passwordConfirmation: 'debil' })
        .expect(400);
      expect(verifyOtp).not.toHaveBeenCalled();
    });

    it('400 POST /auth/password/reset si las contraseñas no coinciden', () => {
      return request(app.getHttpServer())
        .post('/auth/password/reset')
        .send({ ...reset, passwordConfirmation: 'OtraClave1' })
        .expect(400);
    });

    it('400 POST /auth/password/reset con un enlace vencido', async () => {
      verifyOtp.mockResolvedValue({
        data: { session: null, user: null },
        error: { status: 403, code: 'otp_expired', message: 'expired' },
      });

      const res = await request(app.getHttpServer())
        .post('/auth/password/reset')
        .send(reset)
        .expect(400);

      expect(res.body.message).toMatch(/no es válido o ya venció/);
    });
  });

  describe('verificación en dos pasos (ENG-88)', () => {
    const conFactor = {
      data: {
        session: { access_token: 'acc-aal1', refresh_token: 'ref-aal1' },
        user: {
          id: 'uid',
          email: creds.email,
          factors: [{ id: 'f-1', factor_type: 'totp', status: 'verified' }],
        },
      },
      error: null,
    };

    function goTrue(body: unknown, status = 200): Response {
      return {
        ok: status < 400,
        status,
        text: () => Promise.resolve(JSON.stringify(body)),
      } as Response;
    }

    afterEach(() => jest.restoreAllMocks());

    it('con la verificación activa, la contraseña sola no abre la sesión: pide el código', async () => {
      signInWithPassword.mockResolvedValue(conFactor);

      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send(creds)
        .expect(200);

      expect(res.body).toEqual({
        user: { id: 'uid', email: creds.email },
        mfaRequired: true,
      });
      const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
      expect(
        cookies.some((c) =>
          /^sb-mfa-pending=acc-aal1;.*Path=\/auth\/mfa;.*HttpOnly/i.test(c),
        ),
      ).toBe(true);
      // Las de sesión se limpian, no se setean.
      expect(cookies.some((c) => /^sb-access-token=acc/.test(c))).toBe(false);
      expect(cookies.some((c) => /^sb-refresh-token=ref/.test(c))).toBe(false);
    });

    it('el código cambia el primer paso por la sesión completa', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          goTrue({
            factors: [{ id: 'f-1', factor_type: 'totp', status: 'verified' }],
          }),
        )
        .mockResolvedValueOnce(goTrue({ id: 'challenge-1' }))
        .mockResolvedValueOnce(
          goTrue({
            access_token: 'acc-aal2',
            refresh_token: 'ref-aal2',
            user: { id: 'uid', email: creds.email },
          }),
        );

      const res = await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .set('Cookie', 'sb-mfa-pending=acc-aal1')
        .set('CF-Connecting-IP', '203.0.113.7')
        .set('User-Agent', 'Navegador/1.0')
        .send({ code: '123456' })
        .expect(200);

      // Abre la sesión: no se cachea, igual que en mobile.
      expect(res.headers['cache-control']).toBe('no-store');
      expect(auditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'MFA_LOGIN_OK',
          metadata: {
            ip: '203.0.113.7',
            userAgent: 'Navegador/1.0',
            factorId: 'f-1',
          },
        }),
      });
      const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
      expect(
        cookies.some((c) => /^sb-access-token=acc-aal2;.*HttpOnly/i.test(c)),
      ).toBe(true);
      expect(cookies.some((c) => /^sb-refresh-token=ref-aal2;/.test(c))).toBe(
        true,
      );
      expect(cookies.some((c) => /^sb-mfa-pending=;/.test(c))).toBe(true);
      expect(res.body.accessToken).toBeUndefined();
    });

    it('el bloqueo por códigos incorrectos es por persona: un login nuevo no lo reinicia', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const conFactorGoTrue = goTrue({
        id: 'uid',
        factors: [{ id: 'f-1', factor_type: 'totp', status: 'verified' }],
      });
      for (let i = 0; i < 5; i++) {
        fetchSpy
          .mockResolvedValueOnce(conFactorGoTrue)
          .mockResolvedValueOnce(goTrue({ id: 'challenge' }))
          .mockResolvedValueOnce(goTrue({}, 422));
        await request(app.getHttpServer())
          .post('/auth/mfa/verify')
          .set('Cookie', 'sb-mfa-pending=token-login-1')
          .send({ code: '000000' })
          .expect(400);
      }

      // Otro token del primer paso (un login nuevo) de la misma persona.
      fetchSpy.mockResolvedValueOnce(conFactorGoTrue);
      const res = await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .set('Cookie', 'sb-mfa-pending=token-login-2')
        .send({ code: '123456' })
        .expect(429);

      expect(res.body.message).toMatch(/Demasiados códigos incorrectos/);
      expect(auditCreate).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ action: 'MFA_LOGIN_LOCKED' }),
      });
    });

    it('el logout borra también la cookie del primer paso', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/logout')
        .expect(200);

      const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
      expect(
        cookies.some((c) => /^sb-mfa-pending=;.*Path=\/auth\/mfa/.test(c)),
      ).toBe(true);
    });

    it('sin el primer paso, o pasados los cinco minutos, da 401', async () => {
      await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .send({ code: '123456' })
        .expect(401);
    });

    it('un código que no son seis números da 400 sin llamar a Supabase', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');

      await request(app.getHttpServer())
        .post('/auth/mfa/verify')
        .set('Cookie', 'sb-mfa-pending=acc-aal1')
        .send({ code: '12ab' })
        .expect(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
