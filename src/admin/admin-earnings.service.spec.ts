import ExcelJS from 'exceljs';
import type { PrismaService } from '../prisma/prisma.service';
import { AdminEarningsService } from './admin-earnings.service';

const NOW = new Date('2026-12-08T15:00:00.000Z');
const ANA = '22222222-2222-4222-8222-222222222222';
const BRUNO = '33333333-3333-4333-8333-333333333333';
const CARLA = '44444444-4444-4444-8444-444444444444';

function pago(
  pro: { id: string; nombre: string },
  amount: string,
  extra: {
    refunds?: { amount: string; status: string }[];
    commission_percent?: string | null;
    mercadopago_fee?: string | null;
    debt_recovered_amount?: string | null;
    money_release_date?: Date | null;
  } = {},
) {
  const [first_name, last_name] = pro.nombre.split(' ');
  return {
    amount,
    confirmed_at: new Date('2026-12-02T13:00:00.000Z'),
    commission_percent: '10.00',
    mercadopago_fee: null,
    debt_recovered_amount: null,
    money_release_date: null,
    refunds: [],
    ...extra,
    appointment: {
      id: `t-${Math.random()}`,
      scheduled_at: new Date('2026-12-04T13:00:00.000Z'),
      patient: { first_name: 'Julián', last_name: 'Sosa' },
      professional: {
        profile_id: pro.id,
        first_name,
        last_name,
        currency: 'ARS',
      },
    },
  };
}

const Ana = { id: ANA, nombre: 'Ana García' };
const Bruno = { id: BRUNO, nombre: 'Bruno Paz' };

/** ENG-251 — recaudación por profesional para el administrador. */
describe('AdminEarningsService', () => {
  let prisma: {
    payment: { findMany: jest.Mock };
    professionalDebt: { groupBy: jest.Mock };
    professional: { findMany: jest.Mock };
  };
  let service: AdminEarningsService;

  beforeEach(() => {
    prisma = {
      payment: { findMany: jest.fn().mockResolvedValue([]) },
      professionalDebt: { groupBy: jest.fn().mockResolvedValue([]) },
      professional: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AdminEarningsService(prisma as unknown as PrismaService);
  });

  it('test_should_group_payments_by_professional_given_paid_appointments_in_period', async () => {
    prisma.payment.findMany.mockResolvedValue([
      pago(Ana, '18000.00'),
      pago(Bruno, '12000.00'),
      pago(Ana, '18000.00'),
    ]);

    const vista = await service.list({}, NOW);

    expect(vista.rows.map((r) => [r.name, r.turnos, r.cobrado])).toEqual([
      ['Ana García', 2, 36000],
      ['Bruno Paz', 1, 12000],
    ]);
    expect(vista.totals).toMatchObject({
      cobrado: 48000,
      turnos: 3,
      profesionales: 2,
    });
    // Mismo período y misma base que "Mis cobros" y el panel de plataforma.
    expect(prisma.payment.findMany.mock.calls[0][0].where).toEqual({
      status: { in: ['APROBADO', 'REEMBOLSADO', 'CONTRACARGO'] },
      confirmed_at: {
        gte: new Date('2026-12-01T03:00:00.000Z'),
        lt: new Date('2026-12-09T03:00:00.000Z'),
      },
    });
  });

  it('test_should_split_commission_and_professional_net_given_policy_percentage', async () => {
    prisma.payment.findMany.mockResolvedValue([
      pago(Ana, '18000.00', { mercadopago_fee: '1080.00' }),
    ]);

    const [fila] = (await service.list({}, NOW)).rows;

    expect(fila).toMatchObject({
      cobrado: 18000,
      comision: 1800,
      costoMercadoPago: 1080,
      neto: 15120,
    });
  });

  it('test_should_subtract_refunds_given_refunded_appointment', async () => {
    prisma.payment.findMany.mockResolvedValue([
      pago(Ana, '18000.00', {
        mercadopago_fee: '1080.00',
        refunds: [{ amount: '9000.00', status: 'PROCESADO' }],
      }),
    ]);

    const [fila] = (await service.list({}, NOW)).rows;

    expect(fila).toMatchObject({
      reembolsado: 9000,
      contracargos: 0,
      comision: 900,
      costoMercadoPago: 540,
      neto: 7560,
    });
  });

  it('test_should_add_up_to_collected_given_every_row', async () => {
    prisma.payment.findMany.mockResolvedValue([
      pago(Ana, '18000.00', {
        mercadopago_fee: '1080.00',
        debt_recovered_amount: '2000.00',
        refunds: [{ amount: '4500.00', status: 'PROCESADO' }],
      }),
      pago(Bruno, '12345.67', {
        commission_percent: '15.00',
        mercadopago_fee: '741.00',
      }),
      pago(Bruno, '9500.50', { commission_percent: null }),
    ]);

    const { rows, totals } = await service.list({}, NOW);

    for (const r of [...rows, totals]) {
      const partes =
        r.reembolsado +
        r.comision +
        r.costoMercadoPago +
        r.deudaRecuperada +
        r.neto;
      expect(Math.round(partes * 100)).toBe(Math.round(r.cobrado * 100));
    }
  });

  it('test_should_list_professional_with_open_debt_given_no_payments_in_period', async () => {
    prisma.payment.findMany.mockResolvedValue([pago(Ana, '18000.00')]);
    prisma.professionalDebt.groupBy.mockResolvedValue([
      { professional_id: CARLA, _sum: { balance: '4500.00' } },
      { professional_id: ANA, _sum: { balance: '1000.00' } },
    ]);
    prisma.professional.findMany.mockResolvedValue([
      { profile_id: CARLA, first_name: 'Carla', last_name: 'Ruiz' },
    ]);

    const vista = await service.list({}, NOW);

    expect(vista.rows.map((r) => [r.name, r.cobrado, r.saldoAdeudado])).toEqual(
      [
        ['Ana García', 18000, 1000],
        ['Carla Ruiz', 0, 4500],
      ],
    );
    expect(vista.totals.saldoAdeudado).toBe(5500);
  });

  it('sin cobros ni deudas, la tabla viene vacía y los totales en cero', async () => {
    const vista = await service.list({}, NOW);

    expect(vista.rows).toEqual([]);
    expect(vista.totals).toMatchObject({
      cobrado: 0,
      neto: 0,
      profesionales: 0,
    });
  });

  it('el Excel tiene una fila por profesional y los totales al pie', async () => {
    prisma.payment.findMany.mockResolvedValue([
      pago(Ana, '18000.00', { mercadopago_fee: '1080.00' }),
      pago(Bruno, '12000.00'),
    ]);

    const { filename, xlsx } = await service.exportXlsx({}, NOW);
    const libro = new ExcelJS.Workbook();
    await libro.xlsx.load(xlsx as unknown as ArrayBuffer);
    const filas = libro
      .getWorksheet('Recaudación')!
      .getSheetValues()
      .filter(Boolean) as unknown[][];

    expect(filename).toBe('recaudacion-2026-12-01-a-2026-12-08.xlsx');
    const encabezado = filas.findIndex((f) => f[1] === 'Profesional');
    expect(filas[encabezado + 1].slice(1, 5)).toEqual([
      'Ana García',
      1,
      18000,
      0,
    ]);
    const total = filas[filas.length - 1];
    expect(total.slice(1, 4)).toEqual(['Total', 2, 30000]);
  });
});
