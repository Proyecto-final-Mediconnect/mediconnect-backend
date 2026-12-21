import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '../generated/prisma';
import type { MercadoPagoAccountService } from '../src/payments/mercadopago-account.service';
import type {
  MercadoPagoPayment,
  MercadoPagoService,
} from '../src/payments/mercadopago.service';
import {
  PaymentReconciliationService,
  type ReconciliationSummary,
} from '../src/payments/payment-reconciliation.service';
import type { PrismaService } from '../src/prisma/prisma.service';

/**
 * ENG-254 — Idempotencia de la conciliación contra Postgres de verdad.
 *
 * El unit test usa una base en memoria que imita el índice único parcial
 * `payment_reconciliation_issues_open_key`, así que no prueba el índice. Acá
 * se crea el índice con el SQL de la migración (el CI de integración arma la
 * base con `prisma db push`, que no lo conoce: Prisma no expresa el `where`) y
 * se cruzan dos corridas: la segunda corre entera mientras la primera espera a
 * MercadoPago, así que la primera llega a escribir con la foto vieja (sin
 * diferencias abiertas) e intenta crear la misma. Sin el índice quedarían dos
 * abiertas para el mismo pago y campo.
 */

const MIGRATION = join(
  __dirname,
  '..',
  'prisma',
  'migrations',
  '20261209120000_eng254_conciliacion_mercadopago',
  'migration.sql',
);
const OPEN_KEY = 'payment_reconciliation_issues_open_key';

/** El `create unique index` del índice parcial, tal cual está en la migración. */
function openKeyStatement(): string {
  const match = new RegExp(
    `create unique index if not exists ${OPEN_KEY}[^;]*;`,
    'i',
  ).exec(readFileSync(MIGRATION, 'utf8'));
  if (!match) throw new Error(`No encontré ${OPEN_KEY} en la migración.`);
  return match[0];
}

describe('Conciliación con MercadoPago (integration)', () => {
  const prisma = new PrismaClient();

  // Lejos de cualquier dato de otros specs: las ventanas del job (día anterior,
  // 7 y 30 días) solo agarran el pago de este spec.
  const NOW = new Date('2031-03-10T09:15:00.000Z');
  const YESTERDAY = new Date('2031-03-09T15:00:00.000Z');
  const MP_ID = `mp-eng254-${randomUUID()}`;

  const patientId = randomUUID();
  const professionalId = randomUUID();
  let paymentId: string;
  let createdIndex = false;

  const getPayment = jest.fn<Promise<MercadoPagoPayment>, [string]>();
  const service = new PaymentReconciliationService(
    prisma as unknown as PrismaService,
    {
      getPayment,
      isConfigured: () => true,
    } as unknown as MercadoPagoService,
    {} as MercadoPagoAccountService,
  );

  /** MercadoPago informa otro monto: una diferencia en `amount`. */
  const reported = (id: string): MercadoPagoPayment => ({
    id,
    status: 'approved',
    statusDetail: 'accredited',
    transactionAmount: 14000,
    currencyId: 'ARS',
    externalReference: null,
    paymentMethodId: 'visa',
    approvedAt: YESTERDAY.toISOString(),
    mercadopagoFee: 980.55,
    moneyReleaseDate: '2031-03-22T15:00:00.000Z',
    collectorId: '555',
    marketplaceFee: null,
    transactionAmountRefunded: 0,
  });

  beforeAll(async () => {
    const [{ exists }] = await prisma.$queryRawUnsafe<{ exists: boolean }[]>(
      `select exists (select 1 from pg_indexes where indexname = '${OPEN_KEY}') as exists`,
    );
    if (!exists) {
      await prisma.$executeRawUnsafe(openKeyStatement());
      createdIndex = true;
    }

    await prisma.profile.createMany({
      data: [
        { id: patientId, email: `p-${patientId}@test.local`, role: 'PACIENTE' },
        {
          id: professionalId,
          email: `pro-${professionalId}@test.local`,
          role: 'PROFESIONAL',
        },
      ],
    });
    await prisma.patient.create({
      data: {
        profile_id: patientId,
        first_name: 'Test',
        last_name: 'Paciente',
      },
    });
    await prisma.professional.create({
      data: {
        profile_id: professionalId,
        first_name: 'Test',
        last_name: 'Profesional',
        license_number: `MP-${professionalId.slice(0, 8)}`,
      },
    });
    const appointment = await prisma.appointment.create({
      data: {
        patient_id: patientId,
        professional_id: professionalId,
        scheduled_at: new Date('2031-03-12T15:00:00.000Z'),
        duration_minutes: 30,
        price: 15000,
        status: 'CONFIRMADO',
      },
    });
    const payment = await prisma.payment.create({
      data: {
        appointment_id: appointment.id,
        amount: 15000,
        status: 'APROBADO',
        mercadopago_payment_id: MP_ID,
        created_at: YESTERDAY,
        confirmed_at: YESTERDAY,
        collector_id: '555',
        commission_amount: 1500,
        mercadopago_fee: 980.55,
        net_amount: 12519.45,
        money_release_date: new Date('2031-03-22T15:00:00.000Z'),
      },
    });
    paymentId = payment.id;
  });

  afterAll(async () => {
    await prisma.paymentReconciliationIssue.deleteMany({
      where: { payment_id: paymentId },
    });
    await prisma.payment.deleteMany({ where: { id: paymentId } });
    await prisma.appointment.deleteMany({ where: { patient_id: patientId } });
    await prisma.patient.deleteMany({ where: { profile_id: patientId } });
    await prisma.professional.deleteMany({
      where: { profile_id: professionalId },
    });
    await prisma.profile.deleteMany({
      where: { id: { in: [patientId, professionalId] } },
    });
    if (createdIndex) {
      await prisma.$executeRawUnsafe(`drop index if exists ${OPEN_KEY}`);
    }
    await prisma.$disconnect();
  });

  it('test_should_keep_single_open_issue_given_two_crossed_runs', async () => {
    const crossed: { run?: Promise<ReconciliationSummary> } = {};
    getPayment.mockImplementation(async (id: string) => {
      // La primera consulta (corrida A) deja correr entera a la corrida B
      // antes de contestar.
      if (!crossed.run) {
        crossed.run = service.reconcile(NOW);
        await crossed.run;
      }
      return reported(id);
    });

    const first = await service.reconcile(NOW);
    const second = await crossed.run;

    const open = await prisma.paymentReconciliationIssue.findMany({
      where: { payment_id: paymentId, resolved_at: null },
    });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      field: 'amount',
      expected: '15000.00',
      actual: '14000.00',
    });
    // B la creó; A intentó crearla de nuevo y el índice la descartó.
    expect(second?.issues).toBe(1);
    expect(first.issues).toBe(0);
  });

  it('test_should_allow_new_open_issue_given_previous_one_resolved', async () => {
    await prisma.paymentReconciliationIssue.updateMany({
      where: { payment_id: paymentId, resolved_at: null },
      data: { resolved_at: NOW },
    });
    getPayment.mockImplementation((id: string) =>
      Promise.resolve(reported(id)),
    );

    const later = new Date(NOW.getTime() + 60_000);
    const summary = await service.reconcile(later);

    expect(summary.issues).toBe(1);
    const all = await prisma.paymentReconciliationIssue.findMany({
      where: { payment_id: paymentId, field: 'amount' },
    });
    expect(all).toHaveLength(2);
  });
});
