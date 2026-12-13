import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { PrismaClient } from '../generated/prisma';
import type { EmailService } from '../src/notifications/email.service';
import { InAppNotificationsService } from '../src/notifications/in-app-notifications.service';
import type { PushService } from '../src/notifications/push.service';
import type { PrismaService } from '../src/prisma/prisma.service';

/** ENG-264: "Marcar todas como leídas" contra la base real. */
describe('Marcar todas las notificaciones como leídas (integration)', () => {
  const prisma = new PrismaClient();
  const service = new InAppNotificationsService(
    prisma as unknown as PrismaService,
    {} as EmailService,
    {} as PushService,
    {} as ConfigService,
  );
  const NOW = new Date('2026-12-13T12:00:00.000Z');
  const BEFORE = new Date('2026-12-12T12:00:00.000Z');
  const me = randomUUID();
  const other = randomUUID();

  beforeAll(async () => {
    await prisma.profile.createMany({
      data: [
        { id: me, email: `yo-${me}@test.local`, role: 'PACIENTE' },
        { id: other, email: `otro-${other}@test.local`, role: 'PACIENTE' },
      ],
    });
    await prisma.notification.createMany({
      data: [
        {
          user_id: me,
          type: 'TURNO_RESERVADO',
          channel: 'IN_APP',
          payload: {},
        },
        {
          user_id: me,
          type: 'TURNO_CANCELADO',
          channel: 'IN_APP',
          payload: {},
        },
        {
          user_id: me,
          type: 'TURNO_RESERVADO',
          channel: 'IN_APP',
          payload: {},
          read_at: BEFORE,
        },
        {
          user_id: me,
          type: 'TURNO_RESERVADO',
          channel: 'EMAIL',
          payload: {},
        },
        {
          user_id: other,
          type: 'TURNO_RESERVADO',
          channel: 'IN_APP',
          payload: {},
        },
      ],
    });
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({
      where: { user_id: { in: [me, other] } },
    });
    await prisma.profile.deleteMany({ where: { id: { in: [me, other] } } });
    await prisma.$disconnect();
  });

  it('marca solo las in-app propias sin leer y deja el resto como estaba', async () => {
    await expect(service.markAllRead(me, NOW)).resolves.toEqual({ marked: 2 });

    const mine = await prisma.notification.findMany({
      where: { user_id: me },
      select: { channel: true, read_at: true },
    });
    const inApp = mine.filter((n) => n.channel === 'IN_APP');
    expect(
      inApp.filter((n) => n.read_at?.getTime() === NOW.getTime()),
    ).toHaveLength(2);
    // La que ya estaba leída conserva su fecha.
    expect(
      inApp.filter((n) => n.read_at?.getTime() === BEFORE.getTime()),
    ).toHaveLength(1);
    expect(mine.find((n) => n.channel === 'EMAIL')?.read_at).toBeNull();

    const theirs = await prisma.notification.findFirst({
      where: { user_id: other },
    });
    expect(theirs?.read_at).toBeNull();

    await expect(service.markAllRead(me, NOW)).resolves.toEqual({ marked: 0 });
  });
});
