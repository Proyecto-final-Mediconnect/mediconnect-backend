import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { createHash } from 'node:crypto';
import { generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { legalAcceptedPrismaMock } from './legal-accepted.mock';
import { PrismaService } from './../src/prisma/prisma.service';
import { SupabaseService } from './../src/supabase/supabase.service';

/**
 * Documentación que aporta el paciente a nivel HTTP (ENG-164), con la app real:
 * guard, multipart, `ValidationPipe` y que `patients/me/...` no se confunda con
 * `patients/:patientId/...`. Las reglas están en el spec del service.
 */
const ISSUER = 'https://project-ref.supabase.co/auth/v1';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const PROFESSIONAL = '22222222-2222-4222-8222-222222222222';
const DOC = '33333333-3333-4333-8333-333333333333';
const PDF = Buffer.from('%PDF-1.7\ncontenido');
/** El resumen de salud IPS de ejemplo de SALUD-AR (ENG-246). */
const IPS = readFileSync(
  join(__dirname, 'fixtures/ips-argentina-ejemplo.json'),
);

const ROW = {
  id: DOC,
  type: 'ESTUDIO',
  title: 'Hemograma',
  document_date: null,
  source_institution: null,
  mime_type: 'application/pdf',
  size_bytes: PDF.length,
  uploaded_at: new Date('2026-11-02T15:00:00.000Z'),
};

describe('Documentos del paciente (e2e)', () => {
  let app: INestApplication<App>;
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;
  let prisma: {
    appointment: { findFirst: jest.Mock };
    clinicalRecordEntry: { findFirst: jest.Mock };
    auditLog: { create: jest.Mock };
    patient: { findUnique: jest.Mock };
    patientDocument: {
      create: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      updateMany: jest.Mock;
      aggregate: jest.Mock;
    };
    studyAiDraft: { updateMany: jest.Mock };
  };
  let upload: jest.Mock;
  let download: jest.Mock;

  beforeAll(async () => {
    ({ publicKey, privateKey } = await generateKeyPair('ES256'));
  });

  beforeEach(async () => {
    prisma = {
      appointment: { findFirst: jest.fn().mockResolvedValue({ id: 't-1' }) },
      clinicalRecordEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      patient: {
        findUnique: jest.fn().mockResolvedValue({ profile_id: PATIENT }),
      },
      patientDocument: {
        create: jest.fn().mockResolvedValue(ROW),
        findMany: jest.fn().mockResolvedValue([ROW]),
        findUnique: jest.fn().mockResolvedValue({
          id: DOC,
          patient_id: PATIENT,
          storage_path: `${PATIENT}/x.pdf`,
          withdrawn_at: null,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn().mockResolvedValue({
          _count: { _all: 0 },
          _sum: { size_bytes: null },
        }),
      },
      studyAiDraft: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    upload = jest.fn().mockResolvedValue({ error: null });
    download = jest.fn().mockResolvedValue({
      data: { arrayBuffer: () => Promise.resolve(IPS) },
      error: null,
    });

    const supabase = {
      getClient: () => ({ from: () => ({}), auth: {} }),
      getClientForToken: () => ({
        storage: {
          from: () => ({
            createSignedUrl: () =>
              Promise.resolve({
                data: { signedUrl: 'https://x/signed' },
                error: null,
              }),
          }),
        },
      }),
      getServiceClient: () => ({
        storage: {
          from: () => ({
            upload,
            download,
            createSignedUrl: () =>
              Promise.resolve({
                data: { signedUrl: 'https://x/signed' },
                error: null,
              }),
          }),
        },
      }),
      getJWKS: () => publicKey,
      getIssuer: () => ISSUER,
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(SupabaseService)
      .useValue(supabase)
      .overrideProvider(PrismaService)
      .useValue({
        profile: { findUnique: jest.fn() },
        ...legalAcceptedPrismaMock(),
        ...prisma,
      })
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

  function signToken(sub: string): Promise<string> {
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

  it('sin token devuelve 401 y no sube nada', async () => {
    await request(app.getHttpServer())
      .post('/patients/me/documents')
      .field('type', 'ESTUDIO')
      .field('title', 'Hemograma')
      .attach('file', PDF, {
        filename: 'a.pdf',
        contentType: 'application/pdf',
      })
      .expect(401);
    expect(upload).not.toHaveBeenCalled();
  });

  it('sube un PDF con sus datos y devuelve 201', async () => {
    const res = await request(app.getHttpServer())
      .post('/patients/me/documents')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .field('type', 'ESTUDIO')
      .field('title', 'Hemograma')
      .field('documentDate', '2026-09-10')
      .field('sourceInstitution', '')
      .attach('file', PDF, {
        filename: 'a.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);

    expect(res.body).toMatchObject({ id: DOC, type: 'ESTUDIO' });
    expect(upload).toHaveBeenCalled();
  });

  it('un tipo de documento inválido da 400 y no sube nada', async () => {
    await request(app.getHttpServer())
      .post('/patients/me/documents')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .field('type', 'RADIOGRAFIA')
      .field('title', 'Placa')
      .attach('file', PDF, {
        filename: 'a.pdf',
        contentType: 'application/pdf',
      })
      .expect(400);
    expect(upload).not.toHaveBeenCalled();
  });

  it('un PDF con JavaScript da 400 y no sube nada (ENG-217)', async () => {
    const res = await request(app.getHttpServer())
      .post('/patients/me/documents')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .field('type', 'ESTUDIO')
      .field('title', 'Hemograma')
      .attach(
        'file',
        Buffer.from(
          '%PDF-1.7\n1 0 obj\n<< /OpenAction << /S /JavaScript /JS (x) >> >>\nendobj\n',
        ),
        { filename: 'a.pdf', contentType: 'application/pdf' },
      )
      .expect(400);
    expect(res.body.message).toMatch(/contenido activo/);
    expect(upload).not.toHaveBeenCalled();
  });

  it('sin archivo da 400', async () => {
    await request(app.getHttpServer())
      .post('/patients/me/documents')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .field('type', 'ESTUDIO')
      .field('title', 'Hemograma')
      .expect(400);
  });

  it('GET patients/me/documents lista los propios (me no se toma como id)', async () => {
    const res = await request(app.getHttpServer())
      .get('/patients/me/documents')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .expect(200);
    expect(res.body).toHaveLength(1);
  });

  it('un profesional con turno lista los del paciente', async () => {
    await request(app.getHttpServer())
      .get(`/patients/${PATIENT}/documents`)
      .set('Authorization', `Bearer ${await signToken(PROFESSIONAL)}`)
      .expect(200);
  });

  it('un profesional sin relación recibe 403', async () => {
    prisma.appointment.findFirst.mockResolvedValue(null);
    await request(app.getHttpServer())
      .get(`/patients/${PATIENT}/documents`)
      .set('Authorization', `Bearer ${await signToken(PROFESSIONAL)}`)
      .expect(403);
  });

  it('la descarga devuelve una URL firmada y audita al profesional', async () => {
    const res = await request(app.getHttpServer())
      .get(`/patient-documents/${DOC}/download`)
      .set('Authorization', `Bearer ${await signToken(PROFESSIONAL)}`)
      .expect(200);
    expect(res.body.url).toBe('https://x/signed');
    expect(prisma.auditLog.create).toHaveBeenCalled();
  });

  it('retirar un documento propio devuelve 204', async () => {
    await request(app.getHttpServer())
      .delete(`/patients/me/documents/${DOC}`)
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .expect(204);
    expect(prisma.patientDocument.updateMany).toHaveBeenCalled();
  });

  it('retirar uno ajeno o ya retirado devuelve 404', async () => {
    prisma.patientDocument.updateMany.mockResolvedValueOnce({ count: 0 });
    await request(app.getHttpServer())
      .delete(`/patients/me/documents/${DOC}`)
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .expect(404);
  });

  it.each(['2999-01-01', '2026-02-31', '2026-09-10T10:00:00Z', '10/09/2026'])(
    'la fecha "%s" da 400 y no sube nada',
    async (documentDate) => {
      await request(app.getHttpServer())
        .post('/patients/me/documents')
        .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
        .field('type', 'ESTUDIO')
        .field('title', 'Hemograma')
        .field('documentDate', documentDate)
        .attach('file', PDF, {
          filename: 'a.pdf',
          contentType: 'application/pdf',
        })
        .expect(400);
      expect(upload).not.toHaveBeenCalled();
    },
  );

  it('un listado con limit fuera de rango da 400', async () => {
    await request(app.getHttpServer())
      .get('/patients/me/documents?limit=101')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .expect(400);
  });

  // ENG-246: el resumen de salud IPS es un documento más, y se lee ordenado.
  it('sube un resumen de salud IPS como documento', async () => {
    await request(app.getHttpServer())
      .post('/patients/me/documents')
      .set('Authorization', `Bearer ${await signToken(PATIENT)}`)
      .field('type', 'INFORME')
      .field('title', 'Resumen de salud')
      .attach('file', IPS, {
        filename: 'resumen.json',
        contentType: 'application/json',
      })
      .expect(201);
    expect(prisma.patientDocument.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ mime_type: 'application/fhir+json' }),
      }),
    );
  });

  it('GET patient-documents/:id/ips lo devuelve ordenado al profesional y lo audita', async () => {
    prisma.patientDocument.findUnique.mockResolvedValue({
      id: DOC,
      patient_id: PATIENT,
      storage_path: `${PATIENT}/x.json`,
      mime_type: 'application/fhir+json',
      sha256: createHash('sha256').update(IPS).digest('hex'),
      withdrawn_at: null,
    });

    const res = await request(app.getHttpServer())
      .get(`/patient-documents/${DOC}/ips`)
      .set('Authorization', `Bearer ${await signToken(PROFESSIONAL)}`)
      .expect(200);

    expect(res.body.propuesta.conditions).toEqual([
      { nombre: 'Asma', codigo: 'SNOMED 195967001' },
    ]);
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'PATIENT_DOCUMENT_VIEW' }),
    });
  });
});
