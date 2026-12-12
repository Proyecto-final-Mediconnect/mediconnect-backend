import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { EXPO_PUSH_TOKEN_PATTERN, PushService } from './push.service';

const USER = 'user-1';
const A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const B = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';
const MESSAGE = {
  title: 'Nuevo mensaje',
  body: 'Ana García te escribió.',
  data: { tipo: 'NUEVO_MENSAJE', conversationId: 'c-1' },
};

describe('PushService', () => {
  let prisma: {
    pushToken: {
      upsert: jest.Mock;
      deleteMany: jest.Mock;
      findMany: jest.Mock;
    };
    pushReceiptPending: {
      createMany: jest.Mock;
      deleteMany: jest.Mock;
      findMany: jest.Mock;
    };
  };
  let env: Record<string, string | undefined>;
  let fetchMock: jest.SpyInstance;
  let service: PushService;

  function expoAnswers(body: unknown, status = 200) {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }

  beforeEach(() => {
    prisma = {
      pushToken: {
        upsert: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([{ token: A }, { token: B }]),
      },
      pushReceiptPending: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    env = {};
    fetchMock = jest.spyOn(globalThis, 'fetch');
    service = new PushService(
      prisma as unknown as PrismaService,
      { get: (key: string) => env[key] } as unknown as ConfigService,
    );
  });

  afterEach(() => fetchMock.mockRestore());

  it('acepta solo tokens de Expo', () => {
    expect(EXPO_PUSH_TOKEN_PATTERN.test(A)).toBe(true);
    expect(EXPO_PUSH_TOKEN_PATTERN.test('ExpoPushToken[x_y-z]')).toBe(true);
    expect(EXPO_PUSH_TOKEN_PATTERN.test('fcm:abc')).toBe(false);
    expect(EXPO_PUSH_TOKEN_PATTERN.test('ExponentPushToken[a]; drop')).toBe(
      false,
    );
  });

  it('registrar un token que era de otro usuario lo pasa al nuevo', async () => {
    await service.register(USER, A, 'android');

    expect(prisma.pushToken.upsert).toHaveBeenCalledWith({
      where: { token: A },
      create: {
        user_id: USER,
        token: A,
        platform: 'android',
        updated_at: expect.any(Date) as Date,
      },
      update: {
        user_id: USER,
        platform: 'android',
        updated_at: expect.any(Date) as Date,
      },
    });
  });

  it('borrar solo toca el token del propio usuario', async () => {
    await service.unregister(USER, A);

    expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { token: A, user_id: USER },
    });
  });

  it('manda un push por dispositivo al canal de mensajes', async () => {
    expoAnswers({ data: [{ status: 'ok' }, { status: 'ok' }] });

    await service.sendToUser(USER, MESSAGE);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://exp.host/--/api/v2/push/send');
    expect(JSON.parse(init.body as string)).toEqual([
      expect.objectContaining({ to: A, channelId: 'mensajes', ...MESSAGE }),
      expect.objectContaining({ to: B, channelId: 'mensajes', ...MESSAGE }),
    ]);
    expect(init.headers).not.toHaveProperty('Authorization');
    expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
  });

  it('con EXPO_ACCESS_TOKEN lo manda como Bearer', async () => {
    env.EXPO_ACCESS_TOKEN = 'secreto';
    expoAnswers({ data: [{ status: 'ok' }, { status: 'ok' }] });

    await service.sendToUser(USER, MESSAGE);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toHaveProperty('Authorization', 'Bearer secreto');
  });

  it('sin dispositivos no llama a Expo', async () => {
    prisma.pushToken.findMany.mockResolvedValue([]);

    await service.sendToUser(USER, MESSAGE);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('un dispositivo que ya no existe se borra; otro error no', async () => {
    expoAnswers({
      data: [
        { status: 'error', details: { error: 'DeviceNotRegistered' } },
        { status: 'error', details: { error: 'MessageRateExceeded' } },
      ],
    });

    await service.sendToUser(USER, MESSAGE);

    expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: [A] } },
    });
  });

  it.each([
    ['Expo caído', () => fetchMock.mockRejectedValue(new Error('ECONNRESET'))],
    ['un 500', () => expoAnswers({ errors: [] }, 500)],
    [
      'la base falla',
      () => prisma.pushToken.findMany.mockRejectedValue(new Error('db')),
    ],
  ])('nunca tira: %s', async (_, arrange) => {
    arrange();

    await expect(service.sendToUser(USER, MESSAGE)).resolves.toBeUndefined();
    expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
  });

  it('ENG-249: guarda los tickets ok para consultar su receipt', async () => {
    expoAnswers({
      data: [
        { status: 'ok', id: 'ticket-a' },
        { status: 'error', details: { error: 'DeviceNotRegistered' } },
      ],
    });

    await service.sendToUser(USER, MESSAGE);

    expect(prisma.pushReceiptPending.createMany).toHaveBeenCalledWith({
      data: [
        {
          ticket_id: 'ticket-a',
          token: A,
          created_at: expect.any(Date) as Date,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('ENG-249: si no puede guardar los tickets, igual borra los tokens muertos y no tira', async () => {
    expoAnswers({
      data: [
        { status: 'ok', id: 'ticket-a' },
        { status: 'error', details: { error: 'DeviceNotRegistered' } },
      ],
    });
    prisma.pushReceiptPending.createMany.mockRejectedValue(new Error('db'));

    await expect(service.sendToUser(USER, MESSAGE)).resolves.toBeUndefined();
    expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: [B] } },
    });
  });

  describe('receipts (ENG-249)', () => {
    const NOW = new Date('2026-12-10T15:00:00.000Z');
    const SENT = new Date('2026-12-10T14:30:00.000Z');

    function pending(...rows: Array<[string, string, Date?]>) {
      prisma.pushReceiptPending.findMany.mockResolvedValue(
        rows.map(([ticket_id, token, created_at = SENT]) => ({
          ticket_id,
          token,
          created_at,
        })),
      );
    }

    it('test_should_delete_push_token_given_receipt_device_not_registered', async () => {
      pending(['t-a', A], ['t-b', B]);
      prisma.pushToken.deleteMany.mockResolvedValue({ count: 1 });
      expoAnswers({
        data: {
          't-a': {
            status: 'error',
            message: 'device not registered',
            details: { error: 'DeviceNotRegistered' },
          },
          't-b': { status: 'ok' },
        },
      });

      const summary = await service.checkReceipts(NOW);

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://exp.host/--/api/v2/push/getReceipts');
      expect(JSON.parse(init.body as string)).toEqual({ ids: ['t-a', 't-b'] });
      expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({
        where: { OR: [{ token: A, updated_at: { lte: SENT } }] },
      });
      expect(prisma.pushReceiptPending.deleteMany).toHaveBeenLastCalledWith({
        where: { ticket_id: { in: ['t-a', 't-b'] } },
      });
      expect(summary).toEqual({
        checked: 2,
        resolved: 2,
        unregistered: 1,
        errors: 0,
        expired: 0,
      });
    });

    it('test_should_delete_only_tokens_registered_before_send_given_device_not_registered', async () => {
      // Dos pushes al mismo token: se usa el envío más reciente, así un token
      // registrado de nuevo después de ese envío no se borra (lo filtra la base).
      const LATER = new Date('2026-12-10T14:40:00.000Z');
      pending(['t-a', A, SENT], ['t-a2', A, LATER]);
      prisma.pushToken.deleteMany.mockResolvedValue({ count: 0 });
      const notRegistered = {
        status: 'error',
        details: { error: 'DeviceNotRegistered' },
      };
      expoAnswers({ data: { 't-a': notRegistered, 't-a2': notRegistered } });

      const summary = await service.checkReceipts(NOW);

      expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({
        where: { OR: [{ token: A, updated_at: { lte: LATER } }] },
      });
      expect(prisma.pushReceiptPending.deleteMany).toHaveBeenLastCalledWith({
        where: { ticket_id: { in: ['t-a', 't-a2'] } },
      });
      expect(summary.unregistered).toBe(0);
      expect(summary.resolved).toBe(2);
    });

    it('test_should_keep_push_token_given_receipt_ok', async () => {
      pending(['t-a', A]);
      expoAnswers({ data: { 't-a': { status: 'ok' } } });

      await service.checkReceipts(NOW);

      expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.pushReceiptPending.deleteMany).toHaveBeenLastCalledWith({
        where: { ticket_id: { in: ['t-a'] } },
      });
    });

    it('un ticket sin receipt todavía sigue pendiente', async () => {
      pending(['t-a', A]);
      expoAnswers({ data: {} });

      const summary = await service.checkReceipts(NOW);

      // Solo la purga de los vencidos: el pendiente no se borra.
      expect(prisma.pushReceiptPending.deleteMany).toHaveBeenCalledTimes(1);
      expect(summary.resolved).toBe(0);
    });

    it('test_should_purge_pending_receipts_given_older_than_24h', async () => {
      prisma.pushReceiptPending.deleteMany.mockResolvedValue({ count: 3 });

      const summary = await service.checkReceipts(NOW);

      expect(prisma.pushReceiptPending.deleteMany).toHaveBeenCalledWith({
        where: { created_at: { lt: new Date('2026-12-09T15:00:00.000Z') } },
      });
      expect(summary.expired).toBe(3);
      // Sin pendientes listos no se le pregunta a Expo.
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('solo consulta los de más de 15 minutos, de a 1000', async () => {
      await service.checkReceipts(NOW);

      expect(prisma.pushReceiptPending.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { created_at: { lte: new Date('2026-12-10T14:45:00.000Z') } },
          orderBy: { created_at: 'asc' },
          take: 1000,
        }),
      );
    });

    it('otro error se loguea con su código, sin el texto del push ni el token', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      pending(['t-a', A]);
      expoAnswers({
        data: {
          't-a': {
            status: 'error',
            message: MESSAGE.body,
            details: { error: 'MessageRateExceeded' },
          },
        },
      });

      const summary = await service.checkReceipts(NOW);

      expect(summary.errors).toBe(1);
      expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
      const logged = String((warn.mock.calls[0] as unknown[])[0]);
      expect(logged).toContain('MessageRateExceeded');
      expect(logged).not.toContain(MESSAGE.body);
      expect(logged).not.toContain(A);
      warn.mockRestore();
    });

    it('si Expo falla, tira para que el job quede en ERROR y no borra nada', async () => {
      pending(['t-a', A]);
      expoAnswers({ errors: [] }, 503);

      await expect(service.checkReceipts(NOW)).rejects.toThrow(/503/);
      expect(prisma.pushToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.pushReceiptPending.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('usa EXPO_PUSH_URL para apuntar a un mock', async () => {
      env.EXPO_PUSH_URL = 'http://localhost:4010';
      pending(['t-a', A]);
      expoAnswers({ data: {} });

      await service.checkReceipts(NOW);

      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'http://localhost:4010/--/api/v2/push/getReceipts',
      );
    });
  });
});
