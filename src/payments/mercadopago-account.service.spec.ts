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
  MercadoPagoAccountService,
  NoPaymentAccountError,
} from './mercadopago-account.service';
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
    };
    auditLog: { create: jest.Mock };
    appointment: { count: jest.Mock };
    payment: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };
  let env: Record<string, string>;
  const realFetch = global.fetch;

  beforeEach(() => {
    env = { ...ENV };
    row = null;
    cipher = new MercadoPagoTokenCipher(parseKeyring(generateKeyEntry('k1')));
    const apply = (data: Record<string, unknown>) => {
      row = { ...(row ?? {}), ...data };
      return row;
    };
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
    service = new MercadoPagoAccountService(
      prisma as unknown as PrismaService,
      config as unknown as ConfigService,
      mercadopago as unknown as MercadoPagoService,
      cipher,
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

    it('una caída de MercadoPago deja ERROR y se reintenta', async () => {
      await linked(86_400);
      global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));

      await expect(service.refreshExpiring(NOW)).resolves.toMatchObject({
        failed: 1,
      });
      expect(row?.status).toBe('ERROR');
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
      expect(row?.status).toBe('ERROR');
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
