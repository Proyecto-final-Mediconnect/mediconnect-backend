import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { StudyConsentService } from './../src/study-drafts/study-consent.service';
import { StudyDraftsService } from './../src/study-drafts/study-drafts.service';
import { SupabaseService } from './../src/supabase/supabase.service';
import { legalAcceptedPrismaMock } from './legal-accepted.mock';

/**
 * Borrador de HC desde un PDF a nivel HTTP: rutas, rol, `ValidationPipe` y
 * códigos. Las reglas (permisos, estados, concurrencia) están en el spec de
 * integración.
 */
const ISSUER = 'https://project-ref.supabase.co/auth/v1';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const PROFESSIONAL = '22222222-2222-4222-8222-222222222222';
const DOC = '33333333-3333-4333-8333-333333333333';
const DRAFT = '44444444-4444-4444-8444-444444444444';

const SIGN = {
  studyType: 'Hemograma',
  date: '03/11/2026',
  results: [
    {
      analyte: 'Hemoglobina',
      value: '13,5',
      unit: 'g/dL',
      referenceRange: '12,0 - 16,0',
    },
  ],
  conclusion: '',
};

describe('Borradores de HC desde un PDF (e2e)', () => {
  let app: INestApplication<App>;
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;
  let drafts: Record<string, jest.Mock>;
  let consent: Record<string, jest.Mock>;

  beforeAll(async () => {
    ({ publicKey, privateKey } = await generateKeyPair('ES256'));
  });

  beforeEach(async () => {
    const view = { id: DRAFT, state: 'EXTRAYENDO' };
    drafts = {
      request: jest.fn().mockResolvedValue(view),
      listForPatient: jest
        .fn()
        .mockResolvedValue({ enabled: true, patientConsent: true, drafts: [] }),
      get: jest.fn().mockResolvedValue(view),
      confirm: jest.fn().mockResolvedValue(view),
      sign: jest.fn().mockResolvedValue({ ...view, state: 'FIRMADO' }),
      discard: jest.fn().mockResolvedValue(view),
      retry: jest.fn().mockResolvedValue(view),
    };
    const consentView = {
      available: true,
      version: '2026-12-14',
      text: ['Texto'],
      status: 'PENDING',
    };
    consent = {
      get: jest.fn().mockResolvedValue(consentView),
      decide: jest
        .fn()
        .mockResolvedValue({ ...consentView, status: 'GRANTED' }),
    };
    const roles: Record<string, string> = {
      [PATIENT]: 'PACIENTE',
      [PROFESSIONAL]: 'PROFESIONAL',
    };
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(SupabaseService)
      .useValue({
        getClient: () => ({ from: () => ({}), auth: {} }),
        getJWKS: () => publicKey,
        getIssuer: () => ISSUER,
      })
      .overrideProvider(PrismaService)
      .useValue({
        ...legalAcceptedPrismaMock(),
        profile: {
          findUnique: jest.fn(({ where }: { where: { id: string } }) =>
            Promise.resolve({
              id: where.id,
              role: roles[where.id],
              deleted_at: null,
            }),
          ),
        },
      })
      .overrideProvider(StudyDraftsService)
      .useValue(drafts)
      .overrideProvider(StudyConsentService)
      .useValue(consent)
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

  function token(sub: string): Promise<string> {
    return new SignJWT({
      email: 'x@test.com',
      role: 'authenticated',
      aal: 'aal2',
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  it('sin token devuelve 401', async () => {
    await request(app.getHttpServer())
      .post(`/patient-documents/${DOC}/ai-drafts`)
      .expect(401);
    expect(drafts.request).not.toHaveBeenCalled();
  });

  it('un paciente no puede pedir un borrador (403)', async () => {
    await request(app.getHttpServer())
      .post(`/patient-documents/${DOC}/ai-drafts`)
      .set('Authorization', `Bearer ${await token(PATIENT)}`)
      .expect(403);
    expect(drafts.request).not.toHaveBeenCalled();
  });

  it('el profesional lo pide con 202 y el id sale del JWT', async () => {
    await request(app.getHttpServer())
      .post(`/patient-documents/${DOC}/ai-drafts`)
      .set('Authorization', `Bearer ${await token(PROFESSIONAL)}`)
      .expect(202);
    expect(drafts.request).toHaveBeenCalledWith(PROFESSIONAL, DOC);
  });

  it('un id que no es UUID da 400', async () => {
    await request(app.getHttpServer())
      .get('/study-drafts/no-es-uuid')
      .set('Authorization', `Bearer ${await token(PROFESSIONAL)}`)
      .expect(400);
  });

  it('lista, lee, descarta y reintenta', async () => {
    const auth = `Bearer ${await token(PROFESSIONAL)}`;
    const server = app.getHttpServer();
    await request(server)
      .get(`/patients/${PATIENT}/ai-drafts`)
      .set('Authorization', auth)
      .expect(200, { enabled: true, patientConsent: true, drafts: [] });
    await request(server)
      .get(`/study-drafts/${DRAFT}`)
      .set('Authorization', auth)
      .expect(200);
    await request(server)
      .post(`/study-drafts/${DRAFT}/discard`)
      .set('Authorization', auth)
      .expect(200);
    await request(server)
      .post(`/study-drafts/${DRAFT}/retry`)
      .set('Authorization', auth)
      .expect(202);
  });

  it('confirmar exige el SHA-256 del texto', async () => {
    const auth = `Bearer ${await token(PROFESSIONAL)}`;
    await request(app.getHttpServer())
      .post(`/study-drafts/${DRAFT}/confirm`)
      .set('Authorization', auth)
      .send({ textSha256: 'abc' })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/study-drafts/${DRAFT}/confirm`)
      .set('Authorization', auth)
      .send({ textSha256: 'a'.repeat(64) })
      .expect(202);
    expect(drafts.confirm).toHaveBeenCalledWith(PROFESSIONAL, DRAFT, {
      textSha256: 'a'.repeat(64),
    });
  });

  it('firmar valida el borrador y devuelve 201', async () => {
    const auth = `Bearer ${await token(PROFESSIONAL)}`;
    await request(app.getHttpServer())
      .post(`/study-drafts/${DRAFT}/sign`)
      .set('Authorization', auth)
      .send({ ...SIGN, results: [{ analyte: 'Hemoglobina' }] })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/study-drafts/${DRAFT}/sign`)
      .set('Authorization', auth)
      .send({ ...SIGN, professionalId: PATIENT })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/study-drafts/${DRAFT}/sign`)
      .set('Authorization', auth)
      .send({ ...SIGN, studyType: '   ' })
      .expect(400);
    expect(drafts.sign).not.toHaveBeenCalled();

    await request(app.getHttpServer())
      .post(`/study-drafts/${DRAFT}/sign`)
      .set('Authorization', auth)
      .send(SIGN)
      .expect(201);
    expect(drafts.sign).toHaveBeenCalledWith(
      PROFESSIONAL,
      DRAFT,
      expect.objectContaining({ studyType: 'Hemograma' }),
    );
  });

  describe('consentimiento del paciente (ENG-269)', () => {
    it('el paciente lo lee y lo decide; el id sale del JWT', async () => {
      const auth = `Bearer ${await token(PATIENT)}`;
      const server = app.getHttpServer();
      await request(server)
        .get('/me/ai-study-consent')
        .set('Authorization', auth)
        .expect(200);
      expect(consent.get).toHaveBeenCalledWith(PATIENT);
      await request(server)
        .put('/me/ai-study-consent')
        .set('Authorization', auth)
        .send({ accepted: true, version: '2026-12-14' })
        .expect(200);
      expect(consent.decide).toHaveBeenCalledWith(PATIENT, {
        accepted: true,
        version: '2026-12-14',
      });
    });

    it('valida el body', async () => {
      const auth = `Bearer ${await token(PATIENT)}`;
      await request(app.getHttpServer())
        .put('/me/ai-study-consent')
        .set('Authorization', auth)
        .send({ accepted: 'si', version: '2026-12-14' })
        .expect(400);
      await request(app.getHttpServer())
        .put('/me/ai-study-consent')
        .set('Authorization', auth)
        .send({ accepted: true, version: '2026-12-14', patientId: PATIENT })
        .expect(400);
      expect(consent.decide).not.toHaveBeenCalled();
    });

    it('un profesional no puede consentir por el paciente (403)', async () => {
      await request(app.getHttpServer())
        .put('/me/ai-study-consent')
        .set('Authorization', `Bearer ${await token(PROFESSIONAL)}`)
        .send({ accepted: true, version: '2026-12-14' })
        .expect(403);
      expect(consent.decide).not.toHaveBeenCalled();
    });
  });
});
