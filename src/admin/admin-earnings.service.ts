import { Injectable } from '@nestjs/common';
import { buildXlsx } from '../common/excel/excel';
import { toLocalDateTime } from '../common/time/argentina-time';
import { currentMonth, resolvePeriod } from '../common/time/period';
import { PrismaService } from '../prisma/prisma.service';
import {
  EARNING_PAYMENT_SELECT,
  earningPaymentsWhere,
  toEarningRow,
  totalsOf,
  type EarningsTotals,
} from '../professionals/earnings.service';

/** La recaudación de un profesional en el período (ENG-251). */
export interface AdminEarningsRow extends EarningsTotals {
  professionalId: string;
  name: string;
  /** Deuda abierta con la plataforma hoy (ADR-019 §5), sea del período o no. */
  saldoAdeudado: number;
}

export interface AdminEarningsView {
  from: string;
  to: string;
  currency: string;
  rows: AdminEarningsRow[];
  totals: EarningsTotals & { saldoAdeudado: number; profesionales: number };
}

/**
 * Recaudación por profesional para el administrador (ENG-251).
 *
 * Es la misma cuenta que "Mis cobros" de cada profesional (ENG-213), sumada:
 * los pagos acreditados en el período, con los reembolsos de esos pagos, la
 * comisión, el costo de MercadoPago, la deuda recuperada y el neto. Así lo que
 * ve el administrador de un profesional es exactamente lo que ve él.
 *
 * Por fila: cobrado = reembolsado + comisión + costo de MercadoPago + deuda
 * recuperada + neto.
 *
 * No hay liquidaciones: con el split el neto va directo a la cuenta de
 * MercadoPago del profesional. "Saldo" es lo que el profesional le debe a la
 * plataforma por reembolsos que cubrió; "a liberar" es lo que MercadoPago
 * todavía retiene.
 *
 * Entran los profesionales con cobros en el período y los que tienen deuda
 * abierta aunque no hayan cobrado: son los que hay que mirar.
 */
@Injectable()
export class AdminEarningsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    query: { from?: string; to?: string },
    now: Date = new Date(),
  ): Promise<AdminEarningsView> {
    const period = resolvePeriod(query.from, query.to, currentMonth(now));

    const [payments, debts] = await Promise.all([
      this.prisma.payment.findMany({
        where: earningPaymentsWhere(period),
        orderBy: [{ confirmed_at: 'desc' }, { id: 'desc' }],
        select: {
          ...EARNING_PAYMENT_SELECT,
          appointment: {
            select: {
              ...EARNING_PAYMENT_SELECT.appointment.select,
              professional: {
                select: {
                  profile_id: true,
                  first_name: true,
                  last_name: true,
                  currency: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.professionalDebt.groupBy({
        by: ['professional_id'],
        where: { status: 'ABIERTA' },
        _sum: { balance: true },
      }),
    ]);

    const saldo = new Map(
      debts.map((d) => [d.professional_id, Number(d._sum.balance ?? 0)]),
    );
    const grupos = new Map<
      string,
      { name: string; rows: ReturnType<typeof toEarningRow>[] }
    >();
    for (const p of payments) {
      const pro = p.appointment.professional;
      const grupo = grupos.get(pro.profile_id) ?? {
        name: `${pro.first_name} ${pro.last_name}`.trim(),
        rows: [],
      };
      grupo.rows.push(toEarningRow(p, now));
      grupos.set(pro.profile_id, grupo);
    }

    // Con deuda abierta y sin cobros en el período: igual aparecen, en cero.
    const sinCobros = [...saldo.keys()].filter((id) => !grupos.has(id));
    if (sinCobros.length > 0) {
      const pros = await this.prisma.professional.findMany({
        where: { profile_id: { in: sinCobros } },
        select: { profile_id: true, first_name: true, last_name: true },
      });
      for (const pro of pros) {
        grupos.set(pro.profile_id, {
          name: `${pro.first_name} ${pro.last_name}`.trim(),
          rows: [],
        });
      }
    }

    const rows: AdminEarningsRow[] = [...grupos.entries()]
      .map(([professionalId, g]) => ({
        professionalId,
        name: g.name,
        ...totalsOf(g.rows),
        saldoAdeudado: saldo.get(professionalId) ?? 0,
      }))
      .sort(
        (a, b) =>
          b.cobrado - a.cobrado ||
          b.saldoAdeudado - a.saldoAdeudado ||
          a.name.localeCompare(b.name, 'es'),
      );

    const todas = [...grupos.values()].flatMap((g) => g.rows);
    return {
      from: period.from,
      to: period.to,
      currency: payments[0]?.appointment.professional.currency ?? 'ARS',
      rows,
      totals: {
        ...totalsOf(todas),
        saldoAdeudado: centavos(rows.reduce((t, r) => t + r.saldoAdeudado, 0)),
        profesionales: rows.length,
      },
    };
  }

  /** La tabla en Excel, con los totales al pie. */
  async exportXlsx(
    query: { from?: string; to?: string },
    now: Date = new Date(),
  ): Promise<{ filename: string; xlsx: Buffer }> {
    const view = await this.list(query, now);
    const generado = toLocalDateTime(now);
    const t = view.totals;
    return {
      filename: `recaudacion-${view.from}-a-${view.to}.xlsx`,
      xlsx: await buildXlsx({
        sheet: 'Recaudación',
        title: 'Recaudación por profesional',
        details: [
          `MediConnect · Generado el ${fechaAR(generado.date)} a las ${generado.startTime}`,
          `Cobros acreditados del ${fechaAR(view.from)} al ${fechaAR(view.to)}`,
        ],
        columns: [
          { header: 'Profesional', width: 30, value: (r) => r.name },
          {
            header: 'Turnos',
            width: 10,
            format: 'entero',
            value: (r) => r.turnos,
          },
          ...MONTOS.map(([header, key]) => ({
            header,
            width: 18,
            format: 'moneda' as const,
            value: (r: AdminEarningsRow) => r[key],
          })),
        ],
        rows: view.rows,
        totals: ['Total', t.turnos, ...MONTOS.map(([, key]) => t[key])],
      }),
    };
  }
}

const MONTOS: [
  string,
  keyof Omit<AdminEarningsRow, 'professionalId' | 'name' | 'turnos'>,
][] = [
  ['Cobrado', 'cobrado'],
  ['Reembolsado', 'reembolsado'],
  ['Contracargos', 'contracargos'],
  ['Comisión', 'comision'],
  ['Cargo de MercadoPago', 'costoMercadoPago'],
  ['Deuda recuperada', 'deudaRecuperada'],
  ['Neto profesional', 'neto'],
  ['A liberar', 'aLiberar'],
  ['Saldo adeudado', 'saldoAdeudado'],
];

function centavos(n: number): number {
  return Math.round(n * 100) / 100;
}

function fechaAR(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}
