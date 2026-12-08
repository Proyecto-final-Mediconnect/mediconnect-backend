import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import type { EmailService } from './email.service';
import { SplitActivationNoticesService } from './split-activation-notices.service';

const ANA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BETO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STARTS_AT = '2027-01-15T03:00:00.000Z';
const NOW = new Date('2026-12-09T12:00:00.000Z');

interface Row {
  user_id: string;
  type: string;
  channel: string;
  payload: { startsAt: string };
}

/**
 * Una `notifications` en memoria: `findMany` filtra por usuario, tipo y
 * `payload.startsAt`, como la consulta real, así se puede correr el job dos
 * veces y ver que no repite.
 */
function fakePrisma(professionals: unknown[]) {
  const rows: Row[] = [];
  const notification = {
    findMany: jest.fn(
      ({
        where,
      }: {
        where: {
          type: string;
          user_id: { in: string[] };
          payload: { equals: string };
        };
      }) =>
        Promise.resolve(
          rows.filter(
            (r) =>
              r.type === where.type &&
              where.user_id.in.includes(r.user_id) &&
              r.payload.startsAt === where.payload.equals,
          ),
        ),
    ),
    create: jest.fn(({ data }: { data: Row }) => {
      rows.push(data);
      return Promise.resolve(data);
    }),
  };
  const professional = {
    findMany: jest.fn().mockResolvedValue(professionals),
  };
  return {
    rows,
    notification,
    professional,
    prisma: { notification, professional } as unknown as PrismaService,
  };
}

const PROFESSIONALS = [
  { profile_id: ANA, first_name: 'Ana', profile: { email: 'ana@test.com' } },
  { profile_id: BETO, first_name: 'Beto', profile: { email: 'beto@test.com' } },
];

/** ENG-255 — el aviso de que se prende el split a quien no vinculó su cuenta. */
describe('SplitActivationNoticesService', () => {
  let email: { isConfigured: jest.Mock; send: jest.Mock };

  const build = (prisma: PrismaService, startsAt: string | undefined) => {
    const config = {
      get: (key: string) =>
        ({
          PAYMENTS_SPLIT_STARTS_AT: startsAt,
          WEB_ORIGIN: 'https://web.test',
        })[key],
    } as unknown as ConfigService;
    return new SplitActivationNoticesService(
      prisma,
      email as unknown as EmailService,
      config,
    );
  };

  beforeEach(() => {
    email = {
      isConfigured: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue('msg-1'),
    };
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('test_should_notify_once_given_unlinked_professionals', async () => {
    const fake = fakePrisma(PROFESSIONALS);
    const service = build(fake.prisma, '2027-01-15');

    const first = await service.notifyUnlinkedProfessionals(NOW);
    const second = await service.notifyUnlinkedProfessionals(NOW);

    expect(first).toEqual({
      startsAt: STARTS_AT,
      pending: 2,
      inApp: 2,
      emails: 2,
      failed: 0,
    });
    expect(second).toMatchObject({ pending: 2, inApp: 0, emails: 0 });
    // Un aviso en la campanita y un mail por profesional, aunque corra dos veces.
    expect(email.send).toHaveBeenCalledTimes(2);
    expect(fake.rows).toHaveLength(4);
    expect(
      fake.rows.filter((r) => r.user_id === ANA).map((r) => r.channel),
    ).toEqual(['IN_APP', 'EMAIL']);
    expect(fake.rows[0]).toMatchObject({
      type: 'ACTIVACION_COBRO_SPLIT',
      payload: { startsAt: STARTS_AT },
    });

    const [mail] = email.send.mock.calls[0] as [
      { to: string; subject: string; text: string; idempotencyKey: string },
    ];
    expect(mail.to).toBe('ana@test.com');
    expect(mail.subject).toBe('Vinculá tu cuenta de MercadoPago');
    expect(mail.text).toContain('Hola, Ana:');
    expect(mail.text).toContain('Desde el 15 de enero');
    expect(mail.text).toContain('https://web.test/profesional/cobros');
    expect(mail.idempotencyKey).toBe(`split-activation:${ANA}:${STARTS_AT}`);
  });

  it('test_should_only_query_validated_professionals_without_usable_account', async () => {
    const fake = fakePrisma([]);
    await build(fake.prisma, '2027-01-15').notifyUnlinkedProfessionals(NOW);

    expect(fake.professional.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'VALIDADO',
          OR: [
            { payment_account: { is: null } },
            {
              payment_account: {
                is: { status: { notIn: ['VINCULADA', 'ERROR'] } },
              },
            },
          ],
        },
      }),
    );
  });

  it('test_should_notify_again_given_new_start_date', async () => {
    const fake = fakePrisma(PROFESSIONALS.slice(0, 1));
    await build(fake.prisma, '2027-01-15').notifyUnlinkedProfessionals(NOW);
    const moved = await build(
      fake.prisma,
      '2027-02-01',
    ).notifyUnlinkedProfessionals(NOW);

    expect(moved).toMatchObject({ inApp: 1, emails: 1 });
    expect(fake.rows).toHaveLength(4);
  });

  it('test_should_do_nothing_given_no_start_date', async () => {
    const fake = fakePrisma(PROFESSIONALS);

    const summary = await build(
      fake.prisma,
      undefined,
    ).notifyUnlinkedProfessionals(NOW);

    expect(summary).toEqual({
      startsAt: null,
      pending: 0,
      inApp: 0,
      emails: 0,
      failed: 0,
    });
    expect(fake.professional.findMany).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('test_should_continue_given_one_professional_fails', async () => {
    const fake = fakePrisma(PROFESSIONALS);
    email.send.mockRejectedValueOnce(new Error('Resend caído'));

    const summary = await build(
      fake.prisma,
      '2027-01-15',
    ).notifyUnlinkedProfessionals(NOW);

    expect(summary).toMatchObject({ inApp: 2, emails: 1, failed: 1 });
    // El mail que falló no quedó registrado: la próxima corrida lo reintenta.
    const retry = await build(
      fake.prisma,
      '2027-01-15',
    ).notifyUnlinkedProfessionals(NOW);
    expect(retry).toMatchObject({ inApp: 0, emails: 1, failed: 0 });
  });

  it('test_should_skip_email_given_resend_not_configured', async () => {
    email.isConfigured.mockReturnValue(false);
    const fake = fakePrisma(PROFESSIONALS);

    const summary = await build(
      fake.prisma,
      '2027-01-15',
    ).notifyUnlinkedProfessionals(NOW);

    expect(summary).toMatchObject({ inApp: 2, emails: 0 });
    expect(email.send).not.toHaveBeenCalled();
  });
});
