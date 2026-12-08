import ExcelJS from 'exceljs';
import { anchoDeColumna, buildXlsx } from './excel';

describe('buildXlsx', () => {
  it('test_should_widen_column_given_header_longer_than_width', () => {
    expect(
      anchoDeColumna({ header: 'Cargo de MercadoPago', width: 18 }),
    ).toBeGreaterThanOrEqual(26);
    expect(anchoDeColumna({ header: 'Neto', width: 16 })).toBe(16);
  });

  it('test_should_indent_right_aligned_header_given_filter_button', async () => {
    const buffer = await buildXlsx({
      sheet: 'Cobros',
      title: 'Cobros',
      columns: [
        {
          header: 'Paciente',
          width: 20,
          value: (r: { p: string; m: number }) => r.p,
        },
        { header: 'Cobrado', width: 16, format: 'moneda', value: (r) => r.m },
      ],
      rows: [{ p: 'Julián', m: 100 }],
    });
    const libro = new ExcelJS.Workbook();
    await libro.xlsx.load(buffer as unknown as ArrayBuffer);
    const hoja = libro.worksheets[0];
    const encabezado = hoja.getRow(3);
    expect(encabezado.getCell(1).value).toBe('Paciente');
    expect(encabezado.getCell(2).alignment?.horizontal).toBe('right');
    expect(encabezado.getCell(2).alignment?.indent).toBeGreaterThan(1);
  });
});
