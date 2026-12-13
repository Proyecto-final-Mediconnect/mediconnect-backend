import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import type { EmailService } from './email.service';
import { ProfessionalAccountNoticesService } from './professional-account-notices.service';

const PRO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** ENG-192 — el mail al profesional con la decisión sobre su matrícula. */
describe('ProfessionalAccountNoticesService · licenseDecided', () => {
  let email: { isConfigured: jest.Mock; send: jest.Mock };
  let findUnique: jest.Mock;
  let service: ProfessionalAccountNoticesService;

  beforeEach(() => {
    email = {
      isConfigured: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue('msg-1'),
    };
    findUnique = jest.fn().mockResolvedValue({
      first_name: 'Ana',
      profile: { email: 'ana@test.com' },
    });
    const config = {
      get: (key: string) =>
        key === 'WEB_ORIGIN' ? 'https://web.test' : undefined,
    } as unknown as ConfigService;
    service = new ProfessionalAccountNoticesService(
      { professional: { findUnique } } as unknown as PrismaService,
      email as unknown as EmailService,
      config,
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('al validar, le dice que ya aparece en el catálogo, con el link a su panel', async () => {
    await service.licenseDecided(PRO, 'VALIDADO', null);

    const [mensaje] = email.send.mock.calls[0] as [
      { to: string; subject: string; text: string; idempotencyKey: string },
    ];
    expect(mensaje.to).toBe('ana@test.com');
    expect(mensaje.subject).toBe('Tu matrícula fue validada');
    expect(mensaje.text).toContain('Hola, Ana:');
    expect(mensaje.text).toContain('ya aparecés en el catálogo');
    expect(mensaje.text).toContain('https://web.test/profesional');
    expect(mensaje.idempotencyKey).toBe(`license:${PRO}:VALIDADO`);
  });

  it('al rechazar, le dice el motivo', async () => {
    await service.licenseDecided(PRO, 'RECHAZADO', 'No figura en REFEPS.');

    const [mensaje] = email.send.mock.calls[0] as [
      { subject: string; text: string },
    ];
    expect(mensaje.subject).toBe('No pudimos validar tu matrícula');
    expect(mensaje.text).toContain('Motivo: No figura en REFEPS.');
  });

  it('al suspender le dice el motivo y qué pasó con sus turnos (ENG-241)', async () => {
    const now = new Date('2026-11-22T12:00:00.000Z');
    await service.suspended(
      PRO,
      'Denuncia verificada.',
      { refunded: 2, cancelled: 1 },
      now,
    );

    const [mensaje] = email.send.mock.calls[0] as [
      { subject: string; text: string; idempotencyKey: string },
    ];
    expect(mensaje.subject).toBe('Suspendimos tu cuenta de MediConnect');
    expect(mensaje.text).toContain('Motivo: Denuncia verificada.');
    expect(mensaje.text).toContain('Cancelamos tus 3 turnos pendientes');
    expect(mensaje.idempotencyKey).toBe(
      `suspended:${PRO}:${now.toISOString()}`,
    );
  });

  it('al reactivar lo invita a revisar su agenda', async () => {
    await service.reactivated(PRO, new Date('2026-11-22T12:00:00.000Z'));

    const [mensaje] = email.send.mock.calls[0] as [
      { subject: string; text: string },
    ];
    expect(mensaje.subject).toBe('Reactivamos tu cuenta de MediConnect');
    expect(mensaje.text).toContain('https://web.test/profesional/agenda');
  });

  it('test_should_tell_amount_cap_and_delist_date_given_debt_registered', async () => {
    // ENG-210 (ADR-019 §5).
    await service.debtRegistered(PRO, {
      id: 'debt-1',
      amount: 16200,
      delistAt: new Date('2027-01-06T12:00:00.000Z'),
      recoveryCapPercent: 50,
    });

    const [mensaje] = email.send.mock.calls[0] as [
      { subject: string; text: string; idempotencyKey: string },
    ];
    expect(mensaje.subject).toBe('Tenés un saldo pendiente con MediConnect');
    expect(mensaje.text).toContain('$ 16.200');
    expect(mensaje.text).toContain('hasta el 50 % de cada uno');
    expect(mensaje.text).toContain('6 de enero de 2027');
    expect(mensaje.text).toContain('https://web.test/profesional/cobros');
    expect(mensaje.idempotencyKey).toBe('debt:debt-1');
  });

  it('sin mail configurado no hace nada', async () => {
    email.isConfigured.mockReturnValue(false);

    await service.licenseDecided(PRO, 'VALIDADO', null);

    expect(findUnique).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('si el envío falla no tira: la decisión ya quedó escrita', async () => {
    email.send.mockRejectedValue(new Error('Resend caído'));

    await expect(
      service.licenseDecided(PRO, 'VALIDADO', null),
    ).resolves.toBeUndefined();
  });
});

/** ENG-257 — la cuenta de MercadoPago del profesional dejó de servir. */
describe('ProfessionalAccountNoticesService · paymentAccountProblem', () => {
  let email: { isConfigured: jest.Mock; send: jest.Mock };
  let create: jest.Mock;
  let updateMany: jest.Mock;
  let service: ProfessionalAccountNoticesService;
  const NOW = new Date('2026-12-09T07:37:00Z');

  beforeEach(() => {
    email = {
      isConfigured: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue('msg-1'),
    };
    create = jest.fn().mockResolvedValue({ id: 'n-1' });
    updateMany = jest.fn().mockResolvedValue({ count: 1 });
    service = new ProfessionalAccountNoticesService(
      {
        notification: { create, updateMany },
        professional: {
          findUnique: jest.fn().mockResolvedValue({
            first_name: 'Ana',
            profile: { email: 'ana@test.com' },
          }),
        },
      } as unknown as PrismaService,
      email as unknown as EmailService,
      {
        get: (k: string) =>
          k === 'WEB_ORIGIN' ? 'https://mediconnect.test' : undefined,
      } as unknown as ConfigService,
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('revocada: aviso en la campanita y mail con el link a Mis cobros', async () => {
    await service.paymentAccountProblem(PRO, 'REVOCADA', NOW);

    expect(create).toHaveBeenCalledWith({
      data: {
        user_id: PRO,
        type: 'CUENTA_MERCADOPAGO',
        channel: 'IN_APP',
        payload: { status: 'REVOCADA' },
        sent_at: NOW,
      },
    });
    const mail = email.send.mock.calls[0][0] as { to: string; html: string };
    expect(mail.to).toBe('ana@test.com');
    expect(mail.html).toContain('https://mediconnect.test/profesional/cobros');
    expect(mail.html).toContain('se desvinculó');
  });

  it('test_should_use_stable_idempotency_key_given_same_status_same_day', async () => {
    await service.paymentAccountProblem(PRO, 'ERROR', NOW);
    await service.paymentAccountProblem(
      PRO,
      'ERROR',
      new Date('2026-12-09T20:00:00Z'),
    );

    const [first, second] = email.send.mock.calls.map(
      ([mail]: [{ idempotencyKey: string }]) => mail.idempotencyKey,
    );
    expect(first).toBe(`mp-account:${PRO}:ERROR:2026-12-09`);
    expect(second).toBe(first);
  });

  it('test_should_mark_pending_notices_read_given_account_restored', async () => {
    await service.paymentAccountRestored(PRO, NOW);

    expect(updateMany).toHaveBeenCalledWith({
      where: { user_id: PRO, type: 'CUENTA_MERCADOPAGO', read_at: null },
      data: { read_at: NOW },
    });
  });

  it('test_should_not_throw_given_mark_read_fails', async () => {
    updateMany.mockRejectedValue(new Error('caída'));

    await expect(
      service.paymentAccountRestored(PRO, NOW),
    ).resolves.toBeUndefined();
  });

  it('si falla la campanita, igual manda el mail y no tira', async () => {
    create.mockRejectedValue(new Error('caída'));

    await expect(
      service.paymentAccountProblem(PRO, 'ERROR', NOW),
    ).resolves.toBeUndefined();
    expect(email.send).toHaveBeenCalled();
  });
});

/** ENG-259 — el aviso a los administradores de las cuentas que dejaron de servir. */
describe('ProfessionalAccountNoticesService · notifyAdminsPaymentAccountProblems', () => {
  const NOW = new Date('2026-12-09T07:37:00Z');
  const OTHER = 'pro-2';
  let createMany: jest.Mock;
  let findMany: jest.Mock;
  let service: ProfessionalAccountNoticesService;

  beforeEach(() => {
    createMany = jest.fn().mockResolvedValue({ count: 2 });
    findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'admin-1' }, { id: 'admin-2' }]);
    service = new ProfessionalAccountNoticesService(
      {
        notification: { createMany },
        profile: { findMany },
        professional: {
          findMany: jest.fn().mockResolvedValue([
            { profile_id: PRO, first_name: 'Ana', last_name: 'García' },
            { profile_id: OTHER, first_name: 'Juan', last_name: 'Pérez' },
          ]),
        },
      } as unknown as PrismaService,
      {} as unknown as EmailService,
      { get: () => undefined } as unknown as ConfigService,
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  /** Los avisos que se escribieron en el único `createMany`. */
  function written(): Record<string, unknown>[] {
    expect(createMany).toHaveBeenCalledTimes(1);
    return (createMany.mock.calls[0][0] as { data: Record<string, unknown>[] })
      .data;
  }

  it('deja un aviso a cada administrador, con el profesional y sin turno', async () => {
    await service.notifyAdminsPaymentAccountProblems(
      [{ professionalId: PRO, status: 'REVOCADA' }],
      NOW,
    );

    const data = written();
    expect(data.map((n) => n.user_id)).toEqual(['admin-1', 'admin-2']);
    expect(data[0]).toEqual({
      user_id: 'admin-1',
      type: 'CUENTA_MERCADOPAGO_ADMIN',
      channel: 'IN_APP',
      payload: {
        status: 'REVOCADA',
        professionalId: PRO,
        professional: 'Ana García',
      },
      sent_at: NOW,
    });
  });

  it('test_should_skip_deleted_admins_given_admin_lookup', async () => {
    await service.notifyAdminsPaymentAccountProblems(
      [{ professionalId: PRO, status: 'ERROR' }],
      NOW,
    );

    expect(findMany).toHaveBeenCalledWith({
      where: { role: 'ADMINISTRADOR', deleted_at: null },
      select: { id: true },
    });
  });

  it('test_should_write_one_summary_per_admin_given_several_accounts_failed', async () => {
    await service.notifyAdminsPaymentAccountProblems(
      [
        { professionalId: PRO, status: 'REVOCADA' },
        { professionalId: OTHER, status: 'ERROR' },
      ],
      NOW,
    );

    const data = written();
    expect(data).toHaveLength(2);
    expect(data[0].payload).toEqual({
      accounts: [
        { status: 'REVOCADA', professionalId: PRO, professional: 'Ana García' },
        { status: 'ERROR', professionalId: OTHER, professional: 'Juan Pérez' },
      ],
    });
  });

  it('test_should_write_nothing_given_no_problems', async () => {
    await service.notifyAdminsPaymentAccountProblems([], NOW);

    expect(findMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it('sin administradores no escribe nada', async () => {
    findMany.mockResolvedValue([]);

    await service.notifyAdminsPaymentAccountProblems(
      [{ professionalId: PRO, status: 'ERROR' }],
      NOW,
    );

    expect(createMany).not.toHaveBeenCalled();
  });

  it('nunca tira si falla la base', async () => {
    findMany.mockRejectedValue(new Error('caída'));

    await expect(
      service.notifyAdminsPaymentAccountProblems(
        [{ professionalId: PRO, status: 'ERROR' }],
        NOW,
      ),
    ).resolves.toBeUndefined();
  });
});
