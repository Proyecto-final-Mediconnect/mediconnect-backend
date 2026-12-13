import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { commissionAmount } from '../commission/commission';
import { buildXlsx, excelDate } from '../common/excel/excel';
import { toLocalDateTime } from '../common/time/argentina-time';
import {
  currentMonth,
  resolvePeriod,
  type ReportPeriod,
} from '../common/time/period';
import { PrismaService } from '../prisma/prisma.service';

/** Filas por página de la tabla. */
export const EARNINGS_PAGE_SIZE = 20;

/** Cómo quedó lo cobrado de un turno. */
export type EarningState =
  | 'COBRADO'
  | 'REEMBOLSO_PARCIAL'
  | 'REEMBOLSADO'
  | 'REEMBOLSO_PENDIENTE'
  /** ENG-260: el paciente desconoció el pago y MercadoPago retuvo el monto. */
  | 'CONTRACARGO';

/**
 * Dónde está la plata del cobro (ENG-213): `A_LIBERAR` mientras MercadoPago la
 * retiene, `LIBERADO` cuando ya se puede usar, `SIN_DATO` si MercadoPago no
 * informó la fecha (pagos anteriores al desglose).
 */
export type ReleaseState = 'A_LIBERAR' | 'LIBERADO' | 'SIN_DATO';

/** Un cobro, por turno. Solo el nombre del paciente: ningún dato clínico. */
export interface EarningRow {
  appointmentId: string;
  /** Cuándo se acreditó, ISO-8601. Es lo que ubica el cobro en el período. */
  paidAt: string;
  /** Fecha y hora del turno, en Argentina. */
  date: string;
  startTime: string;
  patient: string;
  amount: number;
  /** Lo devuelto: reembolsos procesados. */
  refunded: number;
  /** Reembolsos pedidos que MercadoPago todavía no procesó. */
  refundPending: number;
  /** ENG-260: lo que MercadoPago retuvo por un contracargo (lo cobrado menos lo ya devuelto). */
  chargedBack: number;
  /** Porcentaje de comisión congelado. `null` en los pagos anteriores (ENG-210). */
  commissionPercent: number | null;
  /** Comisión de la plataforma sobre lo que quedó cobrado. */
  commission: number | null;
  /** Costo de MercadoPago sobre lo que quedó cobrado; `null` si no lo informó. */
  mercadopagoFee: number | null;
  /** Deuda con la plataforma descontada de este cobro (ADR-019 §5). */
  debtRecovered: number;
  /** Lo que le queda: cobrado − reembolsado − comisión − costo de MP − deuda. */
  net: number;
  state: EarningState;
  /** Cuándo MercadoPago libera la plata, ISO-8601. */
  releaseAt: string | null;
  release: ReleaseState;
  /** Porcentaje devuelto, para "Reembolsado 50 %". `null` sin reembolso. */
  refundPercent: number | null;
}

/** Orden de la tabla. Por defecto, lo último que se acreditó primero. */
export type EarningsOrder = 'RECIENTES' | 'ANTIGUOS' | 'MAYOR_MONTO';

/** Filtros de la tabla: recortan las filas, los totales y el Excel por igual. */
export interface EarningsFilters {
  estado?: EarningState;
  /** Parte del nombre del paciente, sin importar mayúsculas ni tildes. */
  paciente?: string;
  orden?: EarningsOrder;
}

export interface EarningsTotals {
  cobrado: number;
  reembolsado: number;
  /** ENG-260: lo retenido por contracargos. */
  contracargos: number;
  comision: number;
  costoMercadoPago: number;
  deudaRecuperada: number;
  neto: number;
  /** Reembolsos pedidos que MercadoPago todavía no procesó. */
  pendiente: number;
  /** Neto que MercadoPago todavía retiene. */
  aLiberar: number;
  /** Neto ya disponible en MercadoPago. */
  liberado: number;
  turnos: number;
}

export interface EarningsView {
  from: string;
  to: string;
  currency: string;
  totals: EarningsTotals;
  rows: EarningRow[];
  pagina: number;
  hayMas: boolean;
  /** Los pacientes con cobros en el período, sin filtrar: para elegir uno. */
  pacientes: string[];
}

/**
 * "Mis cobros" del profesional (ENG-194).
 *
 * ## Qué cuenta como cobrado
 *
 * Los pagos que MercadoPago acreditó (`APROBADO`, o `REEMBOLSADO` si después se
 * devolvió entero) y que se acreditaron en el período: el período es de
 * **cobro**, no de consulta. Un turno sin pagar o liberado no tiene pago
 * acreditado, así que no aparece.
 *
 * ## Reembolsos
 *
 * Se descuenta solo lo devuelto (`refunds` en `PROCESADO`), sea total o
 * parcial. Uno pedido que todavía no salió va aparte como "pendiente" y no se
 * descuenta del neto hasta que se procese; uno rechazado no devolvió nada.
 *
 * ## Montos
 *
 * Se suman en centavos para no arrastrar errores de punto flotante: con
 * decimales binarios, sumar veinte turnos puede dar ...,9999.
 *
 * ## Filtros
 *
 * Estado, paciente y orden se aplican sobre las filas del período, y los
 * totales y el Excel salen de las filas filtradas: "cuánto le cobré a Fulano en
 * octubre" es una pregunta válida. La lista de pacientes no se filtra, para
 * poder cambiar de uno a otro.
 *
 * ## Conciliación (ENG-213, ADR-019 §4 y §7)
 *
 * Cada fila lleva la comisión de la plataforma, el costo de MercadoPago, la
 * deuda recuperada y el neto. Con un reembolso, comisión y costo se reparten en
 * la misma proporción que el cobro: sobre lo que quedó cobrado (ADR-019 §4; la
 * prueba en sandbox mostró el costo de MercadoPago devuelto en proporción). La
 * deuda recuperada no se devuelve. Los pagos anteriores a la comisión no la
 * tienen: su neto es lo cobrado menos lo devuelto.
 *
 * No hay liquidaciones: con el split el cobro va directo a la cuenta de
 * MercadoPago del profesional, que lo libera en la fecha que informa
 * (`money_release_date`). Esto solo muestra.
 */
@Injectable()
export class EarningsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    professionalId: string,
    query: { from?: string; to?: string; pagina?: number } & EarningsFilters,
    now: Date = new Date(),
  ): Promise<EarningsView> {
    const period = resolvePeriod(query.from, query.to, currentMonth(now));
    const { currency, rows: todas } = await this.load(
      professionalId,
      period,
      now,
    );
    const rows = filterRows(todas, query);
    const pagina = query.pagina ?? 1;
    const desde = (pagina - 1) * EARNINGS_PAGE_SIZE;

    return {
      from: period.from,
      to: period.to,
      currency,
      totals: totalsOf(rows),
      rows: rows.slice(desde, desde + EARNINGS_PAGE_SIZE),
      pagina,
      hayMas: rows.length > desde + EARNINGS_PAGE_SIZE,
      pacientes: [...new Set(todas.map((r) => r.patient))].sort((a, b) =>
        a.localeCompare(b, 'es'),
      ),
    };
  }

  /** Las mismas filas que la tabla, todas, en un `.xlsx` con los totales. */
  async exportXlsx(
    professionalId: string,
    query: { from?: string; to?: string } & EarningsFilters,
    now: Date = new Date(),
  ): Promise<{ filename: string; xlsx: Buffer }> {
    const period = resolvePeriod(query.from, query.to, currentMonth(now));
    const { rows } = await this.load(professionalId, period, now);
    const pro = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: { first_name: true, last_name: true },
    });
    return {
      filename: `mis-cobros-${period.from}-a-${period.to}.xlsx`,
      xlsx: await toXlsx(filterRows(rows, query), {
        profesional: [pro?.first_name, pro?.last_name]
          .filter(Boolean)
          .join(' '),
        periodo: period,
        filtros: describeFilters(query),
        now,
      }),
    };
  }

  private async load(
    professionalId: string,
    period: ReportPeriod,
    now: Date,
  ): Promise<{ currency: string; rows: EarningRow[] }> {
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: { currency: true },
    });
    if (!professional) {
      throw new ForbiddenException('Solo los profesionales tienen cobros.');
    }

    const payments = await this.prisma.payment.findMany({
      where: {
        ...earningPaymentsWhere(period),
        appointment: { professional_id: professionalId },
      },
      orderBy: [{ confirmed_at: 'desc' }, { id: 'desc' }],
      select: EARNING_PAYMENT_SELECT,
    });

    const rows = payments.map((p) => toEarningRow(p, now));

    return { currency: professional.currency, rows };
  }
}

/**
 * Los pagos que cuentan como cobrados en el período: acreditados (o devueltos
 * enteros después) con fecha de acreditación en el período. Lo comparten "Mis
 * cobros" y la recaudación del administrador (ENG-251), así cuadran.
 */
export function earningPaymentsWhere(period: ReportPeriod) {
  return {
    status: { in: ['APROBADO', 'REEMBOLSADO', 'CONTRACARGO'] },
    confirmed_at: { gte: period.start, lt: period.end },
  } satisfies Prisma.PaymentWhereInput;
}

export const EARNING_PAYMENT_SELECT = {
  amount: true,
  status: true,
  confirmed_at: true,
  commission_percent: true,
  mercadopago_fee: true,
  debt_recovered_amount: true,
  money_release_date: true,
  refunds: { select: { amount: true, status: true } },
  appointment: {
    select: {
      id: true,
      scheduled_at: true,
      patient: { select: { first_name: true, last_name: true } },
    },
  },
} satisfies Prisma.PaymentSelect;

type EarningPayment = Prisma.PaymentGetPayload<{
  select: typeof EARNING_PAYMENT_SELECT;
}>;

/** Un pago acreditado como fila de la conciliación (ENG-213). */
export function toEarningRow(p: EarningPayment, now: Date): EarningRow {
  const amount = cents(p.amount);
  const refunded = sumCents(p.refunds.filter((r) => r.status === 'PROCESADO'));
  const refundPending = sumCents(
    p.refunds.filter((r) => r.status === 'PENDIENTE'),
  );
  const { date, startTime } = toLocalDateTime(p.appointment.scheduled_at);
  // ENG-260: con un contracargo MercadoPago retiene lo que quedaba cobrado (lo
  // ya devuelto no). Se toma como si no hubiera quedado nada: sin comisión ni
  // costo, neto 0, y cobrado − reembolsado − contracargos cierra en 0.
  const isChargedBack = p.status === 'CONTRACARGO';
  const chargedBack = isChargedBack ? Math.max(amount - refunded, 0) : 0;
  const settled = settle({
    amount,
    refunded: refunded + chargedBack,
    commissionPercent: p.commission_percent,
    mercadopagoFee: p.mercadopago_fee == null ? null : cents(p.mercadopago_fee),
    debtRecovered:
      isChargedBack || p.debt_recovered_amount == null
        ? 0
        : cents(p.debt_recovered_amount),
  });
  return {
    appointmentId: p.appointment.id,
    // `confirmed_at` no es null: el filtro del período lo exige.
    paidAt: (p.confirmed_at as Date).toISOString(),
    date,
    startTime,
    patient:
      `${p.appointment.patient.first_name} ${p.appointment.patient.last_name}`.trim(),
    amount: amount / 100,
    refunded: refunded / 100,
    refundPending: refundPending / 100,
    chargedBack: chargedBack / 100,
    commissionPercent:
      p.commission_percent == null ? null : Number(p.commission_percent),
    commission: settled.commission == null ? null : settled.commission / 100,
    mercadopagoFee:
      settled.mercadopagoFee == null ? null : settled.mercadopagoFee / 100,
    debtRecovered: settled.debtRecovered / 100,
    net: settled.net / 100,
    state: isChargedBack
      ? 'CONTRACARGO'
      : stateOf(amount, refunded, refundPending),
    refundPercent: refunded > 0 ? Math.round((refunded / amount) * 100) : null,
    releaseAt: p.money_release_date?.toISOString() ?? null,
    release: releaseOf(p.money_release_date, now),
  };
}

/** Para comparar nombres sin que mayúsculas ni tildes los distingan. */
function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function filterRows(
  rows: EarningRow[],
  { estado, paciente, orden = 'RECIENTES' }: EarningsFilters,
): EarningRow[] {
  const buscado = paciente ? normalizar(paciente) : '';
  const filtradas = rows.filter(
    (r) =>
      (!estado || r.state === estado) &&
      (!buscado || normalizar(r.patient).includes(buscado)),
  );
  // Las filas ya vienen de la más reciente a la más vieja.
  if (orden === 'ANTIGUOS') return filtradas.reverse();
  if (orden === 'MAYOR_MONTO') {
    return filtradas.sort((a, b) => b.net - a.net || b.amount - a.amount);
  }
  return filtradas;
}

function cents(value: { toString(): string } | number): number {
  return Math.round(Number(value) * 100);
}

function sumCents(items: { amount: { toString(): string } }[]): number {
  return items.reduce((total, item) => total + cents(item.amount), 0);
}

/**
 * Cómo queda repartido un cobro después de sus reembolsos, en centavos. La
 * comisión es la del ADR-019 §4 sobre lo que quedó cobrado (mismo redondeo que
 * al cobrar); el costo de MercadoPago baja en la misma proporción.
 */
export function settle(params: {
  amount: number;
  refunded: number;
  commissionPercent: { toString(): string } | null;
  mercadopagoFee: number | null;
  debtRecovered: number;
}): {
  commission: number | null;
  mercadopagoFee: number | null;
  debtRecovered: number;
  net: number;
} {
  const { amount, refunded, commissionPercent, debtRecovered } = params;
  const kept = Math.max(amount - refunded, 0);
  const commission =
    commissionPercent == null
      ? null
      : cents(commissionAmount(kept / 100, commissionPercent.toString()));
  const mercadopagoFee =
    params.mercadopagoFee == null || amount === 0
      ? params.mercadopagoFee
      : Math.round((params.mercadopagoFee * kept) / amount);
  return {
    commission,
    mercadopagoFee,
    debtRecovered,
    net: kept - (commission ?? 0) - (mercadopagoFee ?? 0) - debtRecovered,
  };
}

function releaseOf(releaseAt: Date | null, now: Date): ReleaseState {
  if (!releaseAt) return 'SIN_DATO';
  return releaseAt > now ? 'A_LIBERAR' : 'LIBERADO';
}

function stateOf(
  amount: number,
  refunded: number,
  pending: number,
): EarningState {
  if (refunded >= amount) return 'REEMBOLSADO';
  if (refunded > 0) return 'REEMBOLSO_PARCIAL';
  if (pending > 0) return 'REEMBOLSO_PENDIENTE';
  return 'COBRADO';
}

export function totalsOf(rows: EarningRow[]): EarningsTotals {
  const suma = (
    key:
      | 'amount'
      | 'refunded'
      | 'refundPending'
      | 'chargedBack'
      | 'commission'
      | 'mercadopagoFee'
      | 'debtRecovered'
      | 'net',
    filas: EarningRow[] = rows,
  ) =>
    filas.reduce((total, row) => total + Math.round((row[key] ?? 0) * 100), 0) /
    100;
  return {
    cobrado: suma('amount'),
    reembolsado: suma('refunded'),
    contracargos: suma('chargedBack'),
    comision: suma('commission'),
    costoMercadoPago: suma('mercadopagoFee'),
    deudaRecuperada: suma('debtRecovered'),
    neto: suma('net'),
    pendiente: suma('refundPending'),
    aLiberar: suma(
      'net',
      rows.filter((r) => r.release === 'A_LIBERAR'),
    ),
    liberado: suma(
      'net',
      rows.filter((r) => r.release === 'LIBERADO'),
    ),
    turnos: rows.length,
  };
}

const ESTADOS: Record<EarningState, string> = {
  COBRADO: 'Cobrado',
  REEMBOLSO_PARCIAL: 'Reembolsado en parte',
  REEMBOLSADO: 'Reembolsado',
  REEMBOLSO_PENDIENTE: 'Reembolso pendiente',
  CONTRACARGO: 'Contracargo',
};

const ORDENES: Record<EarningsOrder, string> = {
  RECIENTES: 'lo último cobrado primero',
  ANTIGUOS: 'lo más antiguo primero',
  MAYOR_MONTO: 'mayor neto primero',
};

/** Los filtros en una línea, para que el Excel diga qué recorte es. */
export function describeFilters({
  estado,
  paciente,
  orden = 'RECIENTES',
}: EarningsFilters): string {
  const partes: string[] = [];
  if (estado) partes.push(`estado «${ESTADOS[estado]}»`);
  if (paciente?.trim()) partes.push(`paciente «${paciente.trim()}»`);
  partes.push(`ordenado por ${ORDENES[orden]}`);
  return partes.join(' · ');
}

function fechaAR(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * La tabla en Excel: las mismas columnas que la pantalla, con fechas y montos
 * de verdad (se ordenan, filtran y suman en Excel), en hora de Argentina, y
 * los totales al pie.
 */
export function toXlsx(
  rows: EarningRow[],
  meta: {
    profesional: string;
    periodo: { from: string; to: string };
    filtros: string;
    now: Date;
  },
): Promise<Buffer> {
  const generado = toLocalDateTime(meta.now);
  const totales = totalsOf(rows);
  return buildXlsx({
    sheet: 'Mis cobros',
    title: 'Mis cobros',
    details: [
      [
        meta.profesional,
        `Generado el ${fechaAR(generado.date)} a las ${generado.startTime}`,
      ]
        .filter(Boolean)
        .join(' · '),
      `Cobros del ${fechaAR(meta.periodo.from)} al ${fechaAR(meta.periodo.to)} · ${meta.filtros}`,
    ],
    columns: [
      {
        header: 'Fecha del cobro',
        width: 20,
        format: 'fechaHora',
        value: (r) => {
          const { date, startTime } = toLocalDateTime(new Date(r.paidAt));
          return excelDate(date, startTime);
        },
      },
      {
        header: 'Turno',
        width: 20,
        format: 'fechaHora',
        value: (r) => excelDate(r.date, r.startTime),
      },
      { header: 'Paciente', width: 28, value: (r) => r.patient },
      {
        header: 'Cobrado',
        width: 16,
        format: 'moneda',
        value: (r) => r.amount,
      },
      {
        header: 'Reembolsado',
        width: 16,
        format: 'moneda',
        value: (r) => r.refunded,
      },
      {
        header: 'Comisión',
        width: 16,
        format: 'moneda',
        value: (r) => r.commission,
      },
      {
        header: 'Cargo de MercadoPago',
        width: 18,
        format: 'moneda',
        value: (r) => r.mercadopagoFee,
      },
      {
        header: 'Deuda descontada',
        width: 18,
        format: 'moneda',
        value: (r) => r.debtRecovered,
      },
      { header: 'Neto', width: 16, format: 'moneda', value: (r) => r.net },
      {
        header: 'Estado',
        width: 24,
        value: (r) =>
          r.state === 'REEMBOLSO_PARCIAL'
            ? `Reembolsado ${r.refundPercent} %`
            : ESTADOS[r.state],
      },
      {
        header: 'Liberación',
        width: 20,
        format: 'fechaHora',
        value: (r) => {
          if (!r.releaseAt) return null;
          const { date, startTime } = toLocalDateTime(new Date(r.releaseAt));
          return excelDate(date, startTime);
        },
      },
    ],
    rows,
    totals: [
      'Total',
      null,
      `${totales.turnos} ${totales.turnos === 1 ? 'turno' : 'turnos'}`,
      totales.cobrado,
      totales.reembolsado,
      totales.comision,
      totales.costoMercadoPago,
      totales.deudaRecuperada,
      totales.neto,
      totales.pendiente > 0 ? 'Hay reembolsos pendientes' : null,
      null,
    ],
  });
}
