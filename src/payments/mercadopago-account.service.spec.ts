import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import {
  generateKeyEntry,
  parseKeyring,
} from '../common/crypto/data-encryption';
import { PrismaService } from '../prisma/prisma.service';
import {
  holderName,
  maskEmail,
  MercadoPagoAccountService,
  NoPaymentAccountError,
  OAuthError,
  refreshErrorKind,
} from './mercadopago-account.service';
import { REFRESH_FAILURES_BEFORE_ERROR } from './mercadopago.config';
import { MercadoPagoService } from './mercadopago.service';
import { MercadoPagoTokenCipher } from './mercadopago-token-cipher';

/**
 * ENG-209 — Vinculación de la cuenta de MercadoPago del profesional por OAuth.
 *
 * Lo que importa: los tokens nunca se guardan en claro, el `state` es de un solo
 * uso y vence, una cuenta de MercadoPago no queda en dos profesionales, y un
 * refresh rechazado deja la cuenta `REVOCADA`.
 */

const PRO = '22222222-2222-4222-8222-222222222222';
const OTHER_PRO = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-07T20:00:00Z');

const ENV: Record<string, string> = {
  MERCADOPAGO_CLIENT_ID: '2385134827907817',
  MERCADOPAGO_CLIENT_SECRET: 'secreto',
  MERCADOPAGO_OAUTH_REDIRECT_URI:
    'https://api.mediconnect.test/payments/mercadopago/oauth/callback',
  WEB_ORIGIN: 'https://mediconnect.test',
};

function tokenResponse(overrides: Record<string, unknown> = {}) {
  return {
    access_token: 'TEST-access-del-profesional',
    refresh_token: 'TG-refresh-del-profesional',
    user_id: 3250900469,
    public_key: 'TEST-public',
    live_mode: false,
    expires_in: 15_552_000,
    ...overrides,
  };
}

function okFetch(body: unknown) {
  return jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

/** `/oauth/token` responde los tokens y `/users/me`, el titular (o falla). */
function fetchWithUser(tokens: unknown, user: object | null): typeof fetch {
  const mock = jest.fn((url: string) => {
    if (url.endsWith('/users/me')) {
      return Promise.resolve(
        user === null
          ? { ok: false, status: 500, text: () => Promise.resolve('caído') }
          : {
              ok: true,
              status: 200,
              text: () => Promise.resolve(JSON.stringify(user)),
            },
      );
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(tokens)),
    });
  });
  return mock as unknown as typeof fetch;
}

const USER = {
  id: 3250900469,
  nickname: 'JUANPEREZ123',
  first_name: 'Juan',
  last_name: 'Pérez',
  email: 'juan.perez@gmail.com',
};

describe('MercadoPagoAccountService', () => {
  let service: MercadoPagoAccountService;
  let cipher: MercadoPagoTokenCipher;
  let row: Record<string, unknown> | null;
  let prisma: {
    professional: { findUnique: jest.Mock };
    professionalPaymentAccount: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      upsert: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    auditLog: { create: jest.Mock };
    appointment: { count: jest.Mock };
    payment: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };
  let env: Record<string, string>;
  let notices: {
    paymentAccountProblem: jest.Mock;
    notifyAdminsPaymentAccountProblems: jest.Mock;
    paymentAccountRestored: jest.Mock;
  };
  const realFetch = global.fetch;

  beforeEach(() => {
    env = { ...ENV };
    row = null;
    cipher = new MercadoPagoTokenCipher(parseKeyring(generateKeyEntry('k1')));
    const apply = (data: Record<string, unknown>) => {
      const next: Record<string, unknown> = { ...(row ?? {}) };
      for (const [key, value] of Object.entries(data)) {
        const increment = (value as { increment?: number } | null)?.increment;
        next[key] =
          typeof increment === 'number'
            ? Number(next[key] ?? 0) + increment
            : value;
      }
      row = next;
      return row;
    };
    /** El `where.status` de un `updateMany`: un valor o `{ in: [...] }`. */
    const matches = (status: unknown) =>
      typeof status === 'string'
        ? row?.status === status
        : (status as { in: unknown[] }).in.includes(row?.status);
    prisma = {
      professional: {
        findUnique: jest.fn().mockResolvedValue({ profile_id: PRO }),
      },
      professionalPaymentAccount: {
        findUnique: jest.fn(() => Promise.resolve(row)),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn(({ create, update }) =>
          Promise.resolve(apply(row ? update : create)),
        ),
        update: jest.fn(({ data }) => Promise.resolve(apply(data))),
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: { status: unknown };
            data: Record<string, unknown>;
          }) => {
            if (!row || !matches(where.status)) {
              return Promise.resolve({ count: 0 });
            }
            apply(data);
            return Promise.resolve({ count: 1 });
          },
        ),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      appointment: { count: jest.fn().mockResolvedValue(0) },
      payment: {
        findUnique: jest.fn().mockResolvedValue({
          model: 'SPLIT',
          appointment: { professional_id: PRO },
        }),
      },
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    const config = {
      get: (key: string) => env[key],
      getOrThrow: (key: string) => {
        if (!env[key]) throw new Error(`falta ${key}`);
        return env[key];
      },
    };
    const mercadopago = { isSandbox: () => true };
    notices = {
      paymentAccountProblem: jest.fn().mockResolvedValue(undefined),
      notifyAdminsPaymentAccountProblems: jest
        .fn()
        .mockResolvedValue(undefined),
      paymentAccountRestored: jest.fn().mockResolvedValue(undefined),
    };
    service = new MercadoPagoAccountService(
      prisma as unknown as PrismaService,
      config as unknown as ConfigService,
      mercadopago as unknown as MercadoPagoService,
      cipher,
      notices as never,
    );
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  /** Empieza la vinculación y devuelve el `state` de la URL. */
  async function start(origen: 'web' | 'app' = 'web'): Promise<string> {
    const { url } = await service.startLink(PRO, origen, NOW);
    return new URL(url).searchParams.get('state')!;
  }

  describe('startLink', () => {
    it('arma la URL de autorización con PKCE y guarda el state como hash', async () => {
      const { url } = await service.startLink(PRO, 'web', NOW);
      const params = new URL(url).searchParams;

      expect(
        url.startsWith('https://auth.mercadopago.com.ar/authorization?'),
      ).toBe(true);
      expect(params.get('client_id')).toBe(ENV.MERCADOPAGO_CLIENT_ID);
      expect(params.get('redirect_uri')).toBe(
        ENV.MERCADOPAGO_OAUTH_REDIRECT_URI,
      );
      expect(params.get('code_challenge_method')).toBe('S256');
      const state = params.get('state')!;
      expect(row?.oauth_state_hash).toBe(
        createHash('sha256').update(state).digest('hex'),
      );
      expect(row?.status).toBe('PENDIENTE');
    });

    it('sin credenciales de la app contesta 503', async () => {
      delete env.MERCADOPAGO_CLIENT_SECRET;
      await expect(service.startLink(PRO)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('sin clave de cifrado contesta 503: un token no se guarda en claro', async () => {
      service = new MercadoPagoAccountService(
        prisma as unknown as PrismaService,
        {
          get: (k: string) => env[k],
          getOrThrow: (k: string) => env[k],
        } as unknown as ConfigService,
        { isSandbox: () => true } as unknown as MercadoPagoService,
        new MercadoPagoTokenCipher(null),
        notices as never,
      );
      await expect(service.startLink(PRO)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('un paciente recibe 403', async () => {
      prisma.professional.findUnique.mockResolvedValue(null);
      await expect(service.startLink(PRO)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('completeLink', () => {
    it('guarda el titular de la cuenta, con el email enmascarado', async () => {
      const state = await start();
      global.fetch = fetchWithUser(tokenResponse(), USER);

      await service.completeLink({ code: 'TG-code', state }, NOW);

      expect(row).toMatchObject({
        status: 'VINCULADA',
        holder_name: 'Juan Pérez',
        holder_email_masked: 'ju***@gmail.com',
      });
      const me = (global.fetch as jest.Mock).mock.calls.find(([url]) =>
        String(url).endsWith('/users/me'),
      );
      expect(me?.[1].headers.Authorization).toBe(
        'Bearer TEST-access-del-profesional',
      );
    });

    it('si MercadoPago no devuelve el titular, vincula igual sin él', async () => {
      const state = await start();
      global.fetch = fetchWithUser(tokenResponse(), null);

      const target = await service.completeLink(
        { code: 'TG-code', state },
        NOW,
      );

      expect(target).toContain('vinculacion=ok');
      expect(row).toMatchObject({
        status: 'VINCULADA',
        holder_name: null,
        holder_email_masked: null,
      });
    });

    it('canjea el code, guarda los tokens cifrados y vuelve a la web', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());

      const target = await service.completeLink(
        { code: 'TG-code', state },
        NOW,
      );

      expect(target).toBe(
        'https://mediconnect.test/profesional/cobros?vinculacion=ok',
      );
      expect(row).toMatchObject({
        status: 'VINCULADA',
        mp_user_id: '3250900469',
      });
      expect(row?.access_token_enc).not.toContain('TEST-access');
      expect(
        cipher.decrypt(PRO, 'access_token', row?.access_token_enc as string),
      ).toBe('TEST-access-del-profesional');
      expect(row?.oauth_state_hash).toBeNull();
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ action: 'MERCADOPAGO_VINCULADA' }),
      });

      const body = new URLSearchParams(
        (global.fetch as jest.Mock).mock.calls[0][1].body as string,
      );
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code_verifier')).toBeTruthy();
      expect(body.get('test_token')).toBe('true');
    });

    it('desde la app vuelve a la app', async () => {
      const state = await start('app');
      global.fetch = okFetch(tokenResponse());

      await expect(
        service.completeLink({ code: 'TG-code', state }, NOW),
      ).resolves.toBe('mediconnect://cobros?vinculacion=ok');
    });

    it('el state es de un solo uso', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());
      await service.completeLink({ code: 'TG-code', state }, NOW);
      prisma.professionalPaymentAccount.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.completeLink({ code: 'TG-code', state }, NOW),
      ).resolves.toContain('vinculacion=vencido');
    });

    it('un state viejo no sirve', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());
      const later = new Date(NOW.getTime() + 11 * 60_000);

      await expect(
        service.completeLink({ code: 'TG-code', state }, later),
      ).resolves.toContain('vinculacion=vencido');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('si el profesional cancela en MercadoPago, no vincula nada', async () => {
      const state = await start();
      global.fetch = jest.fn();

      await expect(
        service.completeLink({ state, error: 'access_denied' }, NOW),
      ).resolves.toContain('vinculacion=cancelado');
      expect(row?.status).toBe('PENDIENTE');
    });

    it('una cuenta de MercadoPago ya vinculada a otro profesional no se repite', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());
      prisma.professionalPaymentAccount.findFirst.mockResolvedValue({
        professional_id: OTHER_PRO,
      });

      await expect(
        service.completeLink({ code: 'TG-code', state }, NOW),
      ).resolves.toContain('vinculacion=en-uso');
      expect(row?.access_token_enc).toBeUndefined();
    });

    it('si MercadoPago rechaza el code, vuelve con error', async () => {
      const state = await start();
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":"invalid_grant"}'),
      });

      await expect(
        service.completeLink({ code: 'TG-code', state }, NOW),
      ).resolves.toContain('vinculacion=error');
    });
  });

  describe('getStatus y unlink', () => {
    it('muestra el titular mientras está vinculada y lo borra al desvincular', async () => {
      const state = await start();
      global.fetch = fetchWithUser(tokenResponse(), USER);
      await service.completeLink({ code: 'TG-code', state }, NOW);
      const onlySelected = ({ select }: { select: Record<string, boolean> }) =>
        Promise.resolve(
          Object.fromEntries(Object.keys(select).map((k) => [k, row?.[k]])),
        );
      prisma.professionalPaymentAccount.findUnique.mockImplementationOnce(
        onlySelected,
      );

      await expect(service.getStatus(PRO)).resolves.toMatchObject({
        holderName: 'Juan Pérez',
        holderEmail: 'ju***@gmail.com',
      });

      await service.unlink(PRO, NOW);
      expect(row).toMatchObject({
        holder_name: null,
        holder_email_masked: null,
      });
    });

    it('sin fila, SIN_VINCULAR', async () => {
      await expect(service.getStatus(PRO)).resolves.toMatchObject({
        available: true,
        status: 'SIN_VINCULAR',
        mpUserId: null,
      });
    });

    it('nunca devuelve tokens', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());
      await service.completeLink({ code: 'TG-code', state }, NOW);
      prisma.professionalPaymentAccount.findUnique.mockImplementationOnce(
        ({ select }: { select: Record<string, boolean> }) =>
          Promise.resolve(
            Object.fromEntries(Object.keys(select).map((k) => [k, row?.[k]])),
          ),
      );

      const view = await service.getStatus(PRO);

      expect(view).toMatchObject({
        status: 'VINCULADA',
        mpUserId: '3250900469',
      });
      expect(JSON.stringify(view)).not.toContain('TEST-access');
    });

    it('test_should_warn_on_unlink_given_future_split_appointments', async () => {
      prisma.appointment.count.mockResolvedValue(2);

      await expect(service.getStatus(PRO, NOW)).resolves.toMatchObject({
        upcomingSplitAppointments: 2,
      });
      // Solo los que todavía no pasaron: un turno viejo sin cerrar no cuenta.
      expect(prisma.appointment.count).toHaveBeenCalledWith({
        where: {
          professional_id: PRO,
          status: { in: ['CONFIRMADO', 'A_REPROGRAMAR'] },
          scheduled_at: { gte: NOW },
          payment: { model: 'SPLIT', status: 'APROBADO' },
        },
      });
    });

    it('test_should_reject_unlink_given_upcoming_split_appointments', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());
      await service.completeLink({ code: 'TG-code', state }, NOW);
      prisma.appointment.count.mockResolvedValue(2);

      await expect(service.unlink(PRO, NOW)).rejects.toThrow(
        /2 turnos pagados/,
      );
      expect(row?.status).toBe('VINCULADA');
      expect(row?.access_token_enc).toEqual(expect.any(String));
    });

    it('test_should_block_switching_account_given_upcoming_split_appointments', async () => {
      const first = await start();
      global.fetch = okFetch(tokenResponse());
      await service.completeLink({ code: 'TG-code', state: first }, NOW);
      prisma.appointment.count.mockResolvedValue(1);

      const second = await start();
      global.fetch = okFetch(tokenResponse({ user_id: 999 }));
      await expect(
        service.completeLink({ code: 'TG-otro', state: second }, NOW),
      ).resolves.toContain('vinculacion=turnos-pendientes');
      expect(row?.mp_user_id).toBe('3250900469');
    });

    it('test_should_allow_relinking_same_account_given_upcoming_split_appointments', async () => {
      const first = await start();
      global.fetch = okFetch(tokenResponse());
      await service.completeLink({ code: 'TG-code', state: first }, NOW);
      prisma.appointment.count.mockResolvedValue(1);

      const second = await start();
      global.fetch = okFetch(tokenResponse());
      await expect(
        service.completeLink({ code: 'TG-otra-vez', state: second }, NOW),
      ).resolves.toContain('vinculacion=ok');
    });

    it('desvincular borra los tokens y deja registro', async () => {
      const state = await start();
      global.fetch = okFetch(tokenResponse());
      await service.completeLink({ code: 'TG-code', state }, NOW);

      const view = await service.unlink(PRO);

      expect(view.status).toBe('SIN_VINCULAR');
      expect(row).toMatchObject({
        status: 'DESVINCULADA',
        access_token_enc: null,
        refresh_token_enc: null,
      });
      expect(prisma.auditLog.create).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ action: 'MERCADOPAGO_DESVINCULADA' }),
      });
    });
  });

  describe('renovación', () => {
    async function linked(expiresIn: number) {
      const state = await start();
      global.fetch = okFetch(tokenResponse({ expires_in: expiresIn }));
      await service.completeLink({ code: 'TG-code', state }, NOW);
      prisma.professionalPaymentAccount.findMany.mockResolvedValue([
        { professional_id: PRO },
      ]);
    }

    it('al renovar actualiza el titular, y si no llega deja el que había', async () => {
      const state = await start();
      global.fetch = fetchWithUser(tokenResponse({ expires_in: 86_400 }), USER);
      await service.completeLink({ code: 'TG-code', state }, NOW);
      prisma.professionalPaymentAccount.findMany.mockResolvedValue([
        { professional_id: PRO },
      ]);

      global.fetch = fetchWithUser(tokenResponse({ expires_in: 86_400 }), {
        ...USER,
        first_name: 'Juan Carlos',
      });
      await service.refreshExpiring(NOW);
      expect(row?.holder_name).toBe('Juan Carlos Pérez');

      global.fetch = fetchWithUser(tokenResponse({ expires_in: 86_400 }), null);
      await service.refreshExpiring(NOW);
      expect(row?.holder_name).toBe('Juan Carlos Pérez');
      expect(row?.holder_email_masked).toBe('ju***@gmail.com');
    });

    /** Renueva, y corre `during` mientras MercadoPago responde el titular. */
    function fetchDuringHolder(during: () => Promise<void> | void) {
      const base = fetchWithUser(
        tokenResponse({ access_token: 'TEST-access-nuevo' }),
        USER,
      );
      return (async (url: string) => {
        if (url.endsWith('/users/me')) await during();
        return base(url);
      }) as typeof fetch;
    }

    it('guarda el token renovado antes de consultar el titular', async () => {
      await linked(86_400);
      let stored = '';
      global.fetch = fetchDuringHolder(() => {
        stored = cipher.decrypt(
          PRO,
          'access_token',
          row?.access_token_enc as string,
        );
      });

      await service.refreshExpiring(NOW);

      expect(stored).toBe('TEST-access-nuevo');
      expect(row?.holder_name).toBe('Juan Pérez');
    });

    it('si desvincula mientras se consulta el titular, queda desvinculada', async () => {
      await linked(86_400);
      global.fetch = fetchDuringHolder(async () => {
        await service.unlink(PRO, NOW);
      });

      await service.refreshExpiring(NOW);

      expect(row).toMatchObject({
        status: 'DESVINCULADA',
        access_token_enc: null,
        refresh_token_enc: null,
        holder_name: null,
        holder_email_masked: null,
      });
    });

    it('solo actualiza el titular de la misma cuenta, y si no se puede guardar renueva igual', async () => {
      await linked(86_400);
      global.fetch = fetchDuringHolder(() => undefined);
      prisma.professionalPaymentAccount.updateMany.mockRejectedValueOnce(
        new Error('base caída'),
      );

      await expect(service.refreshExpiring(NOW)).resolves.toMatchObject({
        refreshed: 1,
        failed: 0,
      });

      expect(prisma.professionalPaymentAccount.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            professional_id: PRO,
            mp_user_id: String(tokenResponse().user_id),
            status: 'VINCULADA',
          },
        }),
      );
      expect(row).toMatchObject({ status: 'VINCULADA', refresh_failures: 0 });
    });

    it('renueva los que vencen pronto y guarda el token nuevo cifrado', async () => {
      await linked(86_400);
      global.fetch = okFetch(
        tokenResponse({ access_token: 'TEST-access-nuevo' }),
      );

      await expect(service.refreshExpiring(NOW)).resolves.toEqual({
        refreshed: 1,
        revoked: 0,
        failed: 0,
      });
      expect(
        cipher.decrypt(PRO, 'access_token', row?.access_token_enc as string),
      ).toBe('TEST-access-nuevo');
      const body = new URLSearchParams(
        (global.fetch as jest.Mock).mock.calls[0][1].body as string,
      );
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('TG-refresh-del-profesional');
    });

    it('test_should_not_notify_given_successful_refresh', async () => {
      await linked(86_400);
      global.fetch = okFetch(tokenResponse());

      await service.refreshExpiring(NOW);

      expect(notices.paymentAccountProblem).not.toHaveBeenCalled();
    });

    it('un refresh rechazado (400) deja la cuenta REVOCADA', async () => {
      await linked(86_400);
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":"invalid_grant"}'),
      });

      await expect(service.refreshExpiring(NOW)).resolves.toMatchObject({
        revoked: 1,
      });
      expect(row?.status).toBe('REVOCADA');
    });

    it('test_should_notify_professional_given_token_revoked', async () => {
      await linked(86_400);
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":"invalid_grant"}'),
      });

      await service.refreshExpiring(NOW);

      expect(notices.paymentAccountProblem).toHaveBeenCalledWith(
        PRO,
        'REVOCADA',
        NOW,
      );
    });

    /** Refresh que falla `times` veces seguidas con una caída de MercadoPago. */
    async function failRefresh(times: number) {
      global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));
      for (let i = 0; i < times; i++) await service.refreshExpiring(NOW);
    }

    function rejectWith(status: number, body: string) {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status,
        text: () => Promise.resolve(body),
      });
    }

    it('test_should_keep_linked_and_not_notify_given_single_outage', async () => {
      await linked(86_400);

      await failRefresh(1);

      expect(row?.status).toBe('VINCULADA');
      expect(row?.refresh_failures).toBe(1);
      expect(notices.paymentAccountProblem).not.toHaveBeenCalled();
    });

    it('test_should_mark_error_and_notify_once_given_consecutive_outages', async () => {
      await linked(86_400);

      await failRefresh(REFRESH_FAILURES_BEFORE_ERROR + 2);

      expect(row?.status).toBe('ERROR');
      expect(notices.paymentAccountProblem).toHaveBeenCalledTimes(1);
      expect(notices.paymentAccountProblem).toHaveBeenCalledWith(
        PRO,
        'ERROR',
        NOW,
      );
    });

    it('test_should_reset_failures_given_success_between_outages', async () => {
      await linked(86_400);
      await failRefresh(REFRESH_FAILURES_BEFORE_ERROR - 1);
      global.fetch = okFetch(tokenResponse({ expires_in: 86_400 }));
      await service.refreshExpiring(NOW);

      await failRefresh(REFRESH_FAILURES_BEFORE_ERROR - 1);

      expect(row?.status).toBe('VINCULADA');
      expect(notices.paymentAccountProblem).not.toHaveBeenCalled();
    });

    it('test_should_notify_once_given_two_processes_fail_concurrently', async () => {
      await linked(86_400);
      rejectWith(400, '{"error":"invalid_grant"}');

      // El job y un checkout leen la cuenta VINCULADA y fallan a la vez.
      await Promise.all([
        service.refreshExpiring(NOW),
        service.getAccessToken(PRO, new Date(NOW.getTime() + 86_400_000)),
      ]);

      expect(row?.status).toBe('REVOCADA');
      expect(notices.paymentAccountProblem).toHaveBeenCalledTimes(1);
      expect(adminNotices()).toEqual([
        [{ professionalId: PRO, status: 'REVOCADA' }],
      ]);
    });

    it('test_should_not_mark_revoked_given_400_without_invalid_grant', async () => {
      await linked(86_400);
      rejectWith(400, '{"error":"invalid_request","message":"bad request"}');

      await service.refreshExpiring(NOW);

      expect(row?.status).toBe('VINCULADA');
      expect(notices.paymentAccountProblem).not.toHaveBeenCalled();
    });

    it('test_should_not_mark_nor_notify_given_invalid_client_secret', async () => {
      await linked(86_400);
      rejectWith(
        400,
        '{"error":"invalid_client","message":"invalid client_id or client_secret"}',
      );

      for (let i = 0; i < REFRESH_FAILURES_BEFORE_ERROR + 1; i++) {
        await service.refreshExpiring(NOW);
      }

      expect(row?.status).toBe('VINCULADA');
      expect(row?.refresh_failures ?? 0).toBe(0);
      expect(notices.paymentAccountProblem).not.toHaveBeenCalled();
    });

    it('test_should_not_mark_nor_notify_given_refresh_token_not_decryptable', async () => {
      await linked(86_400);
      row = { ...row, refresh_token_enc: 'k-otra.basura' };
      global.fetch = jest.fn();

      await expect(service.refreshExpiring(NOW)).resolves.toMatchObject({
        failed: 1,
      });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(row?.status).toBe('VINCULADA');
      expect(notices.paymentAccountProblem).not.toHaveBeenCalled();
    });

    it('test_should_mark_notice_read_given_account_back_to_linked_after_error', async () => {
      await linked(86_400);
      await failRefresh(REFRESH_FAILURES_BEFORE_ERROR);
      global.fetch = okFetch(tokenResponse());

      await service.refreshExpiring(NOW);

      expect(row?.status).toBe('VINCULADA');
      expect(row?.refresh_failures).toBe(0);
      expect(notices.paymentAccountRestored).toHaveBeenCalledWith(PRO, NOW);
    });

    /** Los avisos a los admins que llevan alguna cuenta (sin los vacíos). */
    function adminNotices(): unknown[][] {
      return (
        notices.notifyAdminsPaymentAccountProblems.mock.calls as unknown[][]
      )
        .map(([problems]) => problems as unknown[])
        .filter((problems) => problems.length > 0);
    }

    it('test_should_notify_admins_given_account_revoked', async () => {
      await linked(86_400);
      rejectWith(400, '{"error":"invalid_grant"}');

      await service.refreshExpiring(NOW);

      expect(notices.notifyAdminsPaymentAccountProblems).toHaveBeenCalledWith(
        [{ professionalId: PRO, status: 'REVOCADA' }],
        NOW,
      );
    });

    it('test_should_notify_admins_once_given_consecutive_outages', async () => {
      await linked(86_400);

      await failRefresh(REFRESH_FAILURES_BEFORE_ERROR + 2);

      expect(adminNotices()).toEqual([
        [{ professionalId: PRO, status: 'ERROR' }],
      ]);
    });

    it('test_should_not_notify_admins_given_config_problem', async () => {
      await linked(86_400);
      rejectWith(400, '{"error":"invalid_client"}');

      await service.refreshExpiring(NOW);

      expect(adminNotices()).toEqual([]);
    });

    it('test_should_send_single_admin_summary_given_several_accounts_fail_in_same_run', async () => {
      await linked(86_400);
      // Dos cuentas vinculadas que MercadoPago rechaza en la misma corrida.
      const rows: Record<string, Record<string, unknown>> = {
        [PRO]: { ...row },
        [OTHER_PRO]: {
          ...row,
          professional_id: OTHER_PRO,
          refresh_token_enc: cipher.encrypt(
            OTHER_PRO,
            'refresh_token',
            'TG-otro',
          ),
        },
      };
      const accounts = prisma.professionalPaymentAccount;
      accounts.findMany.mockResolvedValue([
        { professional_id: PRO },
        { professional_id: OTHER_PRO },
      ]);
      accounts.findUnique.mockImplementation(
        ({ where }: { where: { professional_id: string } }) =>
          Promise.resolve(rows[where.professional_id] ?? null),
      );
      accounts.updateMany.mockImplementation(
        ({
          where,
          data,
        }: {
          where: { professional_id: string; status: { in: string[] } };
          data: Record<string, unknown>;
        }) => {
          const target = rows[where.professional_id];
          if (!where.status.in.includes(target.status as string)) {
            return Promise.resolve({ count: 0 });
          }
          Object.assign(target, data);
          return Promise.resolve({ count: 1 });
        },
      );
      rejectWith(400, '{"error":"invalid_grant"}');

      await expect(service.refreshExpiring(NOW)).resolves.toMatchObject({
        revoked: 2,
      });

      expect(notices.paymentAccountProblem).toHaveBeenCalledTimes(2);
      expect(notices.notifyAdminsPaymentAccountProblems).toHaveBeenCalledTimes(
        1,
      );
      expect(notices.notifyAdminsPaymentAccountProblems).toHaveBeenCalledWith(
        [
          { professionalId: PRO, status: 'REVOCADA' },
          { professionalId: OTHER_PRO, status: 'REVOCADA' },
        ],
        NOW,
      );
    });

    it('test_should_mark_notice_read_given_account_relinked', async () => {
      await linked(86_400);

      expect(notices.paymentAccountRestored).toHaveBeenCalledWith(PRO, NOW);
    });

    it('getAccessToken renueva antes de cobrar si vence en menos de un día', async () => {
      await linked(3_600);
      global.fetch = okFetch(
        tokenResponse({ access_token: 'TEST-access-nuevo' }),
      );

      await expect(service.getAccessToken(PRO, NOW)).resolves.toBe(
        'TEST-access-nuevo',
      );
    });

    it('test_should_return_current_token_given_refresh_outage_and_token_not_expired', async () => {
      await linked(3_600);
      global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));

      await expect(service.getAccessToken(PRO, NOW)).resolves.toMatch(/\S/);
      expect(row?.status).toBe('VINCULADA');
    });

    it('getAccessToken sin cuenta vinculada devuelve null', async () => {
      await expect(service.getAccessToken(PRO, NOW)).resolves.toBeNull();
    });

    it('test_should_throw_no_account_given_split_payment_and_unlinked_professional', async () => {
      await linked(86_400);
      await service.unlink(PRO);

      await expect(service.tokenForPayment('pay-1')).rejects.toBeInstanceOf(
        NoPaymentAccountError,
      );
    });

    it('test_should_throw_no_account_given_split_payment_and_revoked_account', async () => {
      await linked(86_400);
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":"invalid_grant"}'),
      });
      await service.refreshExpiring(NOW);
      expect(row?.status).toBe('REVOCADA');

      await expect(service.tokenForPayment('pay-1')).rejects.toBeInstanceOf(
        NoPaymentAccountError,
      );
    });

    it('test_should_throw_no_account_given_split_payment_and_never_linked', async () => {
      // Sin fila de cuenta: el profesional nunca vinculó.
      await expect(service.tokenForPayment('pay-1')).rejects.toBeInstanceOf(
        NoPaymentAccountError,
      );
    });

    it('test_should_throw_transient_error_given_refresh_outage_and_expired_token', async () => {
      // Vence una hora después de NOW: con el reloj real ya venció.
      await linked(3_600);
      global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));

      const error: unknown = await service
        .tokenForPayment('pay-1')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error).not.toBeInstanceOf(NoPaymentAccountError);
    });
  });
});

describe('refreshErrorKind', () => {
  it('test_should_classify_as_revoked_only_given_invalid_grant', () => {
    expect(
      refreshErrorKind(new OAuthError(400, '{"error":"invalid_grant"}')),
    ).toBe('revoked');
    expect(
      refreshErrorKind(new OAuthError(400, '{"error":"invalid_request"}')),
    ).toBe('transient');
  });

  it('test_should_classify_as_config_given_rejected_app_credentials', () => {
    expect(
      refreshErrorKind(new OAuthError(400, '{"error":"invalid_client"}')),
    ).toBe('config');
    expect(refreshErrorKind(new OAuthError(401, 'unauthorized'))).toBe(
      'config',
    );
  });

  it('test_should_classify_as_transient_given_outage', () => {
    expect(refreshErrorKind(new Error('timeout'))).toBe('transient');
    expect(refreshErrorKind(new OAuthError(503, 'unavailable'))).toBe(
      'transient',
    );
  });
});

describe('MercadoPagoTokenCipher', () => {
  const cipher = new MercadoPagoTokenCipher(
    parseKeyring(generateKeyEntry('k1')),
  );

  it('un token copiado a otro profesional o a otro campo no se descifra', () => {
    const stored = cipher.encrypt(PRO, 'access_token', 'APP_USR-secreto');

    expect(cipher.decrypt(PRO, 'access_token', stored)).toBe('APP_USR-secreto');
    expect(() => cipher.decrypt(OTHER_PRO, 'access_token', stored)).toThrow();
    expect(() => cipher.decrypt(PRO, 'refresh_token', stored)).toThrow();
  });
});

describe('titular de la cuenta', () => {
  it('arma el nombre y si no hay usa el apodo', () => {
    expect(holderName({ first_name: ' Juan ', last_name: 'Pérez' })).toBe(
      'Juan Pérez',
    );
    expect(holderName({ first_name: '', nickname: 'CONSULTORIO_JP' })).toBe(
      'CONSULTORIO_JP',
    );
    expect(holderName({})).toBeNull();
  });

  it('enmascara el email', () => {
    expect(maskEmail('juan.perez@gmail.com')).toBe('ju***@gmail.com');
    expect(maskEmail('jp@x.com')).toBe('j***@x.com');
    expect(maskEmail('sin-arroba')).toBeNull();
    expect(maskEmail(undefined)).toBeNull();
  });
});
