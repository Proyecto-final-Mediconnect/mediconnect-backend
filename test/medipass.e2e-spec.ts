import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { SupabaseService } from './../src/supabase/supabase.service';
import { legalAcceptedPrismaMock } from './legal-accepted.mock';

const ISSUER = 'https://project-ref.supabase.co/auth/v1';
const SUB = '11111111-1111-4111-8111-111111111111';
const CODE_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const CARD_ID = '66666666-6666-4666-8666-666666666666';
/** Un token de tarjeta con la forma real: 43 caracteres base64url. */
const TARJETA = 'Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3';

const PATIENT_ROW = {
  first_name: 'Marina',
  last_name: 'Ocampo',
  birth_date: new Date('1991-03-02T00:00:00.000Z'),
};

/**
 * La superficie HTTP del MediPass (ENG-72, ENG-73, ENG-103, ENG-104).
 *
 * Lo que se verifica acá y no en el spec del service es justamente lo que vive
 * en los controllers y en los guards: que las rutas del paciente estén cerradas,
 * que las dos públicas **no** pidan sesión, y que el 400 de validación y el 404
 * de código inválido salgan separados. La web depende de esa diferencia:
 * `openEmergencySession` muestra el mensaje del backend en un 400 y lo reemplaza
 * por "Código inválido o vencido" en cualquier otro 4xx, así que si el backend
 * las mezcla el médico recibe el consejo equivocado.
 */
describe('MediPass (e2e)', () => {
  let app: INestApplication<App>;
  let publicKey: CryptoKey;
  let privateKey: CryptoKey;

  const patientFindUnique = jest.fn();
  const patientUpdate = jest.fn();
  const codeFindFirst = jest.fn();
  const codeCreate = jest.fn();
  const codeUpdateMany = jest.fn();
  const codeUpdate = jest.fn();
  const sessionCreate = jest.fn();
  const sessionFindUnique = jest.fn();
  const sessionFindMany = jest.fn();
  const accessLogCreate = jest.fn();
  const cardFindFirst = jest.fn();
  const cardUpdateMany = jest.fn();
  const cardCreate = jest.fn();
  const sessionUpdateMany = jest.fn();
  const auditLogCreate = jest.fn();
  const professionalFindUnique = jest.fn();

  beforeAll(async () => {
    ({ publicKey, privateKey } = await generateKeyPair('ES256'));
  });

  beforeEach(async () => {
    [
      patientFindUnique,
      patientUpdate,
      codeFindFirst,
      codeCreate,
      codeUpdateMany,
      codeUpdate,
      sessionCreate,
      sessionFindUnique,
      sessionFindMany,
      accessLogCreate,
      cardFindFirst,
      cardUpdateMany,
      cardCreate,
      sessionUpdateMany,
      auditLogCreate,
      professionalFindUnique,
    ].forEach((fn) => fn.mockReset());

    cardFindFirst.mockResolvedValue(null);
    cardUpdateMany.mockResolvedValue({ count: 1 });
    cardCreate.mockImplementation(({ data }: { data: { created_at: Date } }) =>
      Promise.resolve({ id: CARD_ID, created_at: data.created_at }),
    );
    sessionUpdateMany.mockResolvedValue({ count: 0 });
    auditLogCreate.mockResolvedValue({});

    patientFindUnique.mockResolvedValue(PATIENT_ROW);
    codeUpdateMany.mockResolvedValue({ count: 0 });
    sessionCreate.mockResolvedValue({});
    accessLogCreate.mockResolvedValue({});

    const prismaMock = {
      ...legalAcceptedPrismaMock(),
      patient: { findUnique: patientFindUnique, update: patientUpdate },
      mediPassCode: {
        findFirst: codeFindFirst,
        create: codeCreate,
        updateMany: codeUpdateMany,
        update: codeUpdate,
      },
      mediPassSession: {
        create: sessionCreate,
        findUnique: sessionFindUnique,
        findMany: sessionFindMany,
        updateMany: sessionUpdateMany,
      },
      mediPassAccessLog: { create: accessLogCreate },
      // La tarjeta de emergencia (ENG-176).
      mediPassEmergencyCard: {
        findFirst: cardFindFirst,
        updateMany: cardUpdateMany,
        create: cardCreate,
      },
      auditLog: { create: auditLogCreate },
      // El canje verificado del profesional (ENG-139).
      professional: { findUnique: professionalFindUnique },
      // El aviso al paciente al abrirse un acceso (ENG-177).
      notification: { create: jest.fn().mockResolvedValue({ id: 'n-1' }) },
      $transaction: (fn: (tx: unknown) => unknown) => fn(prismaMock),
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

  function signToken(): Promise<string> {
    return new SignJWT({
      email: 'paciente@test.com',
      role: 'authenticated',
      aal: 'aal2',
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setSubject(SUB)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  describe('GET /medipass/me', () => {
    it('sin token no devuelve nada', async () => {
      await request(app.getHttpServer()).get('/medipass/me').expect(401);
      expect(codeFindFirst).not.toHaveBeenCalled();
    });

    it('con token devuelve el código y cuándo rota', async () => {
      const expira = new Date(Date.now() + 300_000);
      codeFindFirst.mockResolvedValue({
        code: 'BCD23FGH',
        expires_at: expira,
      });
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/medipass/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200)
        .expect((res) => {
          // La forma exacta que tipa `MediPassCode` en la web.
          expect(res.body).toEqual({
            codigo: 'BCD23FGH',
            expiraEl: expira.toISOString(),
          });
        });
    });

    it('sin perfil cargado contesta 409 y dice qué hacer', async () => {
      patientFindUnique.mockResolvedValue(null);
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/medipass/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(409)
        .expect((res) => {
          expect(res.body.message).toContain('perfil');
        });
    });
  });

  describe('GET /medipass/me/vital', () => {
    it('sin token no devuelve nada', async () => {
      await request(app.getHttpServer()).get('/medipass/me/vital').expect(401);
    });

    it('devuelve el bloque vital con la forma del contrato', async () => {
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/medipass/me/vital')
        .set('Authorization', `Bearer ${token}`)
        .expect(200)
        .expect((res) => {
          expect(res.body.nombre).toBe('Marina Ocampo');
          expect(typeof res.body.edad).toBe('number');
          // Clínicos pendientes de ENG-134: la pantalla omite los nulos.
          expect(res.body.grupoSanguineo).toBeNull();
          expect(res.body.contacto).toBeNull();
        });
    });
  });

  describe('/medipass/me/scope (ENG-149)', () => {
    const TODO = {
      grupoSanguineo: true,
      alergias: true,
      medicacion: true,
      condiciones: true,
      contacto: true,
    };

    it('sin token no devuelve nada', async () => {
      await request(app.getHttpServer()).get('/medipass/me/scope').expect(401);
    });

    it('sin configurar devuelve todo visible', async () => {
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/medipass/me/scope')
        .set('Authorization', `Bearer ${token}`)
        .expect(200)
        .expect(TODO);
    });

    it('guarda el scope del propio paciente', async () => {
      const token = await signToken();
      patientUpdate.mockResolvedValue({});

      await request(app.getHttpServer())
        .put('/medipass/me/scope')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...TODO, medicacion: false })
        .expect(200)
        .expect({ ...TODO, medicacion: false });
      expect(patientUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profile_id: SUB } }),
      );
    });

    it('un bloque que no es booleano o falta es 400 y no llega a la base', async () => {
      const token = await signToken();

      await request(app.getHttpServer())
        .put('/medipass/me/scope')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...TODO, alergias: 'no' })
        .expect(400);
      await request(app.getHttpServer())
        .put('/medipass/me/scope')
        .set('Authorization', `Bearer ${token}`)
        .send({ alergias: true })
        .expect(400);
      expect(patientUpdate).not.toHaveBeenCalled();
    });
  });

  describe('GET /medipass/me/historial (ENG-76)', () => {
    it('sin token no devuelve nada', async () => {
      await request(app.getHttpServer())
        .get('/medipass/me/historial')
        .expect(401);
      expect(sessionFindMany).not.toHaveBeenCalled();
    });

    it('devuelve los accesos del propio paciente con la forma del contrato', async () => {
      const inicio = new Date('2026-10-18T14:00:00.000Z');
      sessionFindMany.mockResolvedValue([
        {
          id: SESSION_ID,
          consultant_name: 'Dra. Paula Ferrer',
          consultant_license: 'MP-12345',
          started_at: inicio,
          expires_at: new Date(inicio.getTime() + 30 * 60_000),
          revoked_at: null,
          access_logs: [
            { resource_accessed: 'medipass.vital', accessed_at: inicio },
          ],
        },
      ]);
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/medipass/me/historial')
        .set('Authorization', `Bearer ${token}`)
        .expect(200)
        .expect((res) => {
          expect(res.body).toMatchObject({
            pagina: 1,
            hayMas: false,
            accesos: [
              {
                sesionId: SESSION_ID,
                consultante: {
                  nombre: 'Dra. Paula Ferrer',
                  matricula: 'MP-12345',
                },
                estado: 'VENCIDO',
                vistas: [{ recurso: 'medipass.vital' }],
              },
            ],
          });
        });
      // El filtro por paciente sale del token, no de la URL.
      expect(sessionFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { patient_id: SUB } }),
      );
    });

    it('una página inválida es 400 y no llega a la base', async () => {
      const token = await signToken();

      await request(app.getHttpServer())
        .get('/medipass/me/historial?pagina=0')
        .set('Authorization', `Bearer ${token}`)
        .expect(400);
      expect(sessionFindMany).not.toHaveBeenCalled();
    });
  });

  describe('POST /medipass/sessions', () => {
    const valido = {
      codigo: 'BCD23FGH',
      nombre: 'Dra. Paula Ferrer',
      matricula: 'MP 12345',
    };

    it('es público: abre el acceso sin ninguna sesión', async () => {
      // Es el punto del MediPass. Quien escanea el QR en una guardia no tiene
      // cuenta y no va a crearse una ahí.
      codeFindFirst.mockResolvedValue({
        id: CODE_ID,
        patient_id: SUB,
        used_at: null,
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send(valido)
        .expect(201)
        .expect((res) => {
          expect(res.body.sesionId).toMatch(/^[0-9a-f-]{36}$/);
          expect(res.body.vital.nombre).toBe('Marina Ocampo');
          expect(new Date(String(res.body.expiraEl)).getTime()).toBeGreaterThan(
            Date.now(),
          );
        });

      expect(accessLogCreate).toHaveBeenCalledTimes(1);
    });

    it('normaliza el código como lo tipea una persona', async () => {
      codeFindFirst.mockResolvedValue({
        id: CODE_ID,
        patient_id: SUB,
        used_at: null,
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ ...valido, codigo: 'bcd2-3fgh' })
        .expect(201);

      const where = codeFindFirst.mock.calls[0][0] as {
        where: { code: string };
      };
      expect(where.where.code).toBe('BCD23FGH');
    });

    it('un código mal formado es 400 de validación, no "código inválido"', async () => {
      // Si contestara 404, el médico le pediría otro código al paciente en vez
      // de corregir el tipeo.
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ ...valido, codigo: 'XX' })
        .expect(400);

      expect(codeFindFirst).not.toHaveBeenCalled();
    });

    it('sin nombre de quien consulta es 400: el historial sin nombre no sirve', async () => {
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ codigo: valido.codigo })
        .expect(400);
    });

    it('un código que no existe es 404 con el mensaje único', async () => {
      codeFindFirst.mockResolvedValue(null);

      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send(valido)
        .expect(404)
        .expect((res) => {
          expect(res.body.message).toBe('Código inválido o vencido.');
        });

      expect(sessionCreate).not.toHaveBeenCalled();
    });

    it('rechaza campos que no son del contrato', async () => {
      // `forbidNonWhitelisted`: nadie decide desde el cuerpo cuánto dura su
      // propio acceso ni de qué paciente es.
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ ...valido, patientId: SUB, expiraEl: '2030-01-01T00:00:00Z' })
        .expect(400);
    });

    it('test_should_open_session_given_old_web_without_license', async () => {
      // Transición (ENG-139): la web anterior a web#170 no manda la matrícula.
      // El orden de deploy no puede cortar el acceso de emergencia.
      codeFindFirst.mockResolvedValue({
        id: CODE_ID,
        patient_id: SUB,
        used_at: null,
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ codigo: valido.codigo, nombre: valido.nombre })
        .expect(201);

      expect(sessionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          consultant_license: null,
          consultant_verified: false,
        }) as unknown,
      });
    });

    it('test_should_return_400_given_malformed_license', async () => {
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ ...valido, matricula: 'no tengo' })
        .expect(400);
      expect(codeFindFirst).not.toHaveBeenCalled();
    });
  });

  describe('POST /medipass/sessions/profesional (ENG-139)', () => {
    const credencial = { codigo: 'BCD23FGH' };

    it('test_should_return_401_given_no_token', async () => {
      await request(app.getHttpServer())
        .post('/medipass/sessions/profesional')
        .send(credencial)
        .expect(401);

      expect(professionalFindUnique).not.toHaveBeenCalled();
      expect(codeFindFirst).not.toHaveBeenCalled();
    });

    it('test_should_return_403_given_patient_account', async () => {
      // Un paciente no tiene fila de profesional.
      professionalFindUnique.mockResolvedValue(null);
      const token = await signToken();

      await request(app.getHttpServer())
        .post('/medipass/sessions/profesional')
        .set('Authorization', `Bearer ${token}`)
        .send(credencial)
        .expect(403);

      expect(codeFindFirst).not.toHaveBeenCalled();
      expect(sessionCreate).not.toHaveBeenCalled();
    });

    it('test_should_return_403_given_professional_not_validated', async () => {
      professionalFindUnique.mockResolvedValue({
        status: 'PENDIENTE_VALIDACION_MATRICULA',
      });
      const token = await signToken();

      await request(app.getHttpServer())
        .post('/medipass/sessions/profesional')
        .set('Authorization', `Bearer ${token}`)
        .send(credencial)
        .expect(403);

      expect(sessionCreate).not.toHaveBeenCalled();
    });

    it('test_should_return_201_given_validated_professional', async () => {
      professionalFindUnique.mockResolvedValue({
        status: 'VALIDADO',
        first_name: 'Ana',
        last_name: 'Gómez',
        license_number: 'MN 5555',
      });
      codeFindFirst.mockResolvedValue({
        id: CODE_ID,
        patient_id: SESSION_ID,
        used_at: null,
        patient: PATIENT_ROW,
      });
      const token = await signToken();

      await request(app.getHttpServer())
        .post('/medipass/sessions/profesional')
        .set('Authorization', `Bearer ${token}`)
        .send(credencial)
        .expect(201)
        .expect((res) => {
          expect(res.body.sesionId).toMatch(/^[0-9a-f-]{36}$/);
          expect(res.body.vital.nombre).toBe('Marina Ocampo');
        });

      // Quién entró sale del token y de la base, no del cuerpo.
      expect(professionalFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { profile_id: SUB } }),
      );
      expect(sessionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          consultant_profile_id: SUB,
          consultant_name: 'Ana Gómez',
          consultant_license: 'MN 5555',
          consultant_verified: true,
        }) as unknown,
      });
    });

    it('test_should_return_400_given_identity_in_body', async () => {
      // Nombre y matrícula no son del contrato: no se pueden falsear desde el cliente.
      const token = await signToken();

      await request(app.getHttpServer())
        .post('/medipass/sessions/profesional')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...credencial, nombre: 'Otro', matricula: 'MN 1111' })
        .expect(400);

      expect(sessionCreate).not.toHaveBeenCalled();
    });
  });

  describe('/medipass/me/emergency-card (ENG-176)', () => {
    it('sin token no se puede ver, generar ni desactivar', async () => {
      const server = app.getHttpServer();
      await request(server).get('/medipass/me/emergency-card').expect(401);
      await request(server).post('/medipass/me/emergency-card').expect(401);
      await request(server).delete('/medipass/me/emergency-card').expect(401);
      expect(cardCreate).not.toHaveBeenCalled();
    });

    it('GET dice si hay una activa, sin el token', async () => {
      cardFindFirst.mockResolvedValue({
        created_at: new Date('2026-11-04T12:00:00.000Z'),
      });

      await request(app.getHttpServer())
        .get('/medipass/me/emergency-card')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(200)
        .expect((res) => {
          expect(res.body).toEqual({
            activa: true,
            creadaEl: '2026-11-04T12:00:00.000Z',
          });
        });
    });

    it('POST la genera y devuelve el token una sola vez', async () => {
      await request(app.getHttpServer())
        .post('/medipass/me/emergency-card')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(201)
        .expect((res) => {
          expect(res.body.tarjeta).toMatch(/^[A-Za-z0-9_-]{43}$/);
          expect(typeof res.body.creadaEl).toBe('string');
        });

      // Siempre del usuario del token, nunca de un id que venga en el pedido.
      expect(cardCreate.mock.calls[0][0].data.patient_id).toBe(SUB);
    });

    it('DELETE la desactiva y es idempotente', async () => {
      await request(app.getHttpServer())
        .delete('/medipass/me/emergency-card')
        .set('Authorization', `Bearer ${await signToken()}`)
        .expect(204);
    });
  });

  describe('POST /medipass/sessions con la tarjeta (ENG-176)', () => {
    const conTarjeta = {
      tarjeta: TARJETA,
      nombre: 'Dr. Pablo Rivas',
      matricula: 'MP 12345',
    };

    it('es público y abre el acceso con la tarjeta', async () => {
      cardFindFirst.mockResolvedValue({
        id: CARD_ID,
        patient_id: SUB,
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send(conTarjeta)
        .expect(201)
        .expect((res) => {
          expect(res.body.vital.nombre).toBe('Marina Ocampo');
        });

      expect(codeFindFirst).not.toHaveBeenCalled();
      expect(sessionCreate.mock.calls[0][0].data.emergency_card_id).toBe(
        CARD_ID,
      );
    });

    it('una tarjeta desactivada o inexistente es el mismo 404 que un código', async () => {
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send(conTarjeta)
        .expect(404)
        .expect((res) => {
          expect(res.body.message).toBe('Código inválido o vencido.');
        });
    });

    it('un token mal formado es 400 y no llega a la base', async () => {
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ ...conTarjeta, tarjeta: 'corto' })
        .expect(400);
      expect(cardFindFirst).not.toHaveBeenCalled();
    });

    it('código y tarjeta juntos es 400', async () => {
      await request(app.getHttpServer())
        .post('/medipass/sessions')
        .send({ ...conTarjeta, codigo: 'BCD23FGH' })
        .expect(400);
      expect(sessionCreate).not.toHaveBeenCalled();
    });
  });

  describe('GET /medipass/sessions/:id', () => {
    it('es público y devuelve la ficha mientras el acceso vive', async () => {
      const expira = new Date(Date.now() + 600_000);
      sessionFindUnique.mockResolvedValue({
        expires_at: expira,
        revoked_at: null,
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .get(`/medipass/sessions/${SESSION_ID}`)
        .expect(200)
        .expect((res) => {
          expect(res.body).toEqual({
            expiraEl: expira.toISOString(),
            vital: expect.objectContaining({ nombre: 'Marina Ocampo' }),
          });
        });
    });

    it('410 cuando venció, para que la pantalla lo distinga de un corte de red', async () => {
      sessionFindUnique.mockResolvedValue({
        expires_at: new Date(Date.now() - 1_000),
        revoked_at: null,
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .get(`/medipass/sessions/${SESSION_ID}`)
        .expect(410);
    });

    it('410 cuando el paciente la revocó', async () => {
      sessionFindUnique.mockResolvedValue({
        expires_at: new Date(Date.now() + 600_000),
        revoked_at: new Date(),
        patient: PATIENT_ROW,
      });

      await request(app.getHttpServer())
        .get(`/medipass/sessions/${SESSION_ID}`)
        .expect(410);
    });

    it('una sesión inexistente es 404 y no dice más', async () => {
      sessionFindUnique.mockResolvedValue(null);

      await request(app.getHttpServer())
        .get(`/medipass/sessions/${SESSION_ID}`)
        .expect(404);
    });

    it('un id con forma inválida no llega a la base', async () => {
      await request(app.getHttpServer())
        .get('/medipass/sessions/no-es-uuid')
        .expect(404);

      expect(sessionFindUnique).not.toHaveBeenCalled();
    });
  });
});
