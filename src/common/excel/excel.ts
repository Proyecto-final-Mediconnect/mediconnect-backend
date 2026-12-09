import ExcelJS from 'exceljs';

/** Content-Type de un `.xlsx`. */
export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Formato de una columna: decide el formato numérico de Excel y la alineación. */
export type ExcelFormat = 'texto' | 'fecha' | 'fechaHora' | 'entero' | 'moneda';

export interface ExcelColumn<T> {
  header: string;
  /** Ancho en caracteres. */
  width: number;
  format?: ExcelFormat;
  value: (row: T) => string | number | Date | null;
}

export interface ExcelReport<T> {
  /** Nombre de la hoja (máximo 31 caracteres). */
  sheet: string;
  /** Primera fila, en grande: "Mis pacientes". */
  title: string;
  /** Líneas debajo del título: de quién es, cuándo se generó, qué filtros. */
  details?: string[];
  columns: ExcelColumn<T>[];
  rows: T[];
  /**
   * Fila de totales al pie, en negrita, una celda por columna (`null` deja la
   * celda vacía). Toma el formato de cada columna: un monto sale como moneda.
   */
  totals?: (string | number | null)[];
}

/** Los colores de MediConnect, en ARGB. */
const COLOR = {
  marca: 'FF0E7C7B',
  titulo: 'FF0B4F6C',
  gris: 'FF64748B',
  linea: 'FFE3EBEE',
  cebra: 'FFF4F8FA',
  blanco: 'FFFFFFFF',
} as const;

/** Una sola familia en todo el libro: sin esto, cada visor elige la suya. */
const FUENTE = 'Calibri';

const NUM_FMT: Record<ExcelFormat, string | undefined> = {
  texto: undefined,
  fecha: 'dd/mm/yyyy',
  fechaHora: 'dd/mm/yyyy hh:mm',
  entero: '0',
  moneda: '"$" #,##0.00',
};

/**
 * Una fecha y hora de Argentina como `Date` para Excel.
 *
 * Excel no tiene zonas horarias: guarda el número de días y muestra lo que
 * recibió. exceljs escribe los `Date` en UTC, así que se arma un `Date` cuyo
 * UTC *es* la hora de Argentina; si no, una consulta de las 10:00 se vería a
 * las 13:00.
 */
export function excelDate(date: string, time = '00:00'): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm));
}

/**
 * Un reporte en `.xlsx` con la identidad de MediConnect, listo para abrir en
 * Excel: título y detalles arriba, encabezado en verde con filtro, filas con
 * fechas y números de verdad (se pueden ordenar y sumar), panel fijo para que
 * el encabezado no se pierda al bajar, y página horizontal ajustada al ancho
 * para imprimir.
 *
 * Es el reemplazo del CSV: con `;` y coma decimal, el CSV abría bien o mal
 * según la configuración regional de cada Excel.
 */
export async function buildXlsx<T>(report: ExcelReport<T>): Promise<Buffer> {
  const libro = new ExcelJS.Workbook();
  libro.creator = 'MediConnect';
  libro.created = new Date();

  const hoja = libro.addWorksheet(report.sheet.slice(0, 31), {
    pageSetup: {
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
    },
  });
  hoja.columns = report.columns.map((c) => ({ width: anchoDeColumna(c) }));
  const ultimaColumna = report.columns.length;

  const titulo = hoja.addRow([report.title]);
  titulo.font = {
    name: FUENTE,
    size: 16,
    bold: true,
    color: { argb: COLOR.titulo },
  };
  titulo.height = 24;
  for (const linea of report.details ?? []) {
    hoja.addRow([linea]).font = {
      name: FUENTE,
      size: 10,
      color: { argb: COLOR.gris },
    };
  }
  hoja.addRow([]);

  const encabezado = hoja.addRow(report.columns.map((c) => c.header));
  encabezado.height = 22;
  encabezado.eachCell((celda, i) => {
    celda.font = { name: FUENTE, bold: true, color: { argb: COLOR.blanco } };
    celda.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: COLOR.marca },
    };
    const horizontal = alineacion(report.columns[i - 1].format);
    celda.alignment = {
      vertical: 'middle',
      horizontal,
      // El botón del filtro ocupa el borde derecho del encabezado: un título
      // alineado a la derecha (los montos) necesita más sangría para no quedar
      // tapado.
      indent: horizontal === 'right' ? FILTRO_INDENT : 1,
    };
  });
  const filaEncabezado = encabezado.number;

  report.rows.forEach((row, n) => {
    const fila = hoja.addRow(report.columns.map((c) => c.value(row)));
    fila.height = 18;
    fila.eachCell({ includeEmpty: true }, (celda, i) => {
      const columna = report.columns[i - 1];
      const formato = NUM_FMT[columna.format ?? 'texto'];
      if (formato) celda.numFmt = formato;
      celda.font = { name: FUENTE, size: 11 };
      celda.alignment = {
        vertical: 'middle',
        horizontal: alineacion(columna.format),
        indent: 1,
      };
      celda.border = {
        bottom: { style: 'thin', color: { argb: COLOR.linea } },
      };
      if (n % 2 === 1) {
        celda.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: COLOR.cebra },
        };
      }
    });
  });

  if (report.totals) {
    // La fila vacía la separa del bloque de datos: sin ella, el filtro y el
    // orden de Excel la tomarían como una fila más.
    hoja.addRow([]);
    const pie = hoja.addRow(report.totals);
    pie.height = 20;
    pie.eachCell({ includeEmpty: true }, (celda, i) => {
      const columna = report.columns[i - 1];
      if (!columna) return;
      const formato = NUM_FMT[columna.format ?? 'texto'];
      if (formato) celda.numFmt = formato;
      celda.font = { name: FUENTE, size: 11, bold: true };
      celda.alignment = {
        vertical: 'middle',
        // "Total" va a la izquierda aunque caiga en una columna de fechas.
        horizontal:
          typeof celda.value === 'string' ? 'left' : alineacion(columna.format),
        indent: 1,
      };
      celda.border = { top: { style: 'thin', color: { argb: COLOR.marca } } };
    });
  }

  hoja.views = [{ state: 'frozen', ySplit: filaEncabezado }];
  hoja.autoFilter = {
    from: { row: filaEncabezado, column: 1 },
    to: { row: filaEncabezado, column: ultimaColumna },
  };

  return Buffer.from(await libro.xlsx.writeBuffer());
}

/** Sangría del encabezado alineado a la derecha, para esquivar el botón del filtro. */
const FILTRO_INDENT = 3;

/**
 * El ancho pedido, o el que necesita el encabezado en negrita más el botón del
 * filtro, lo que sea mayor: si no, Excel corta el título ("Cargo de MercadoPa").
 */
export function anchoDeColumna(columna: {
  header: string;
  width: number;
}): number {
  return Math.max(columna.width, Math.ceil(columna.header.length * 1.2) + 6);
}

function alineacion(format?: ExcelFormat): 'left' | 'right' | 'center' {
  if (format === 'entero' || format === 'moneda') return 'right';
  if (format === 'fecha' || format === 'fechaHora') return 'center';
  return 'left';
}
