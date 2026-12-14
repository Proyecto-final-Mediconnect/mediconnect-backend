// El texto de un estudio en PDF, página por página, con pdf.js (`unpdf`).
//
// - Sin OCR: un escaneo no tiene texto y el pipeline lo informa (`SIN_TEXTO`).
// - Sin XFA ni fuentes del sistema (pdf.js 5 ya no usa `eval`): el PDF lo subió un paciente y se trata
//   como no confiable (ya se rechazan al subirlo los que traen JavaScript,
//   adjuntos o acciones, ENG-217).
// - Los pedazos de texto se agrupan en renglones por su altura en la página,
//   para que el recorte del encabezado y el pie trabaje por renglón.

import { getDocumentProxy } from 'unpdf';
import { StudyPipelineError } from '../src/ai/study/study-error';
import type { PdfTextExtractor } from '../src/ai/study/study-pipeline';

/** Tope de páginas: un estudio no tiene más; un PDF enorme no se procesa entero. */
export const MAX_PAGES = 30;

interface TextItem {
  str: string;
  transform: number[];
}

export class PdfJsTextExtractor implements PdfTextExtractor {
  async extract(pdf: Uint8Array): Promise<string[]> {
    let doc: Awaited<ReturnType<typeof getDocumentProxy>>;
    try {
      doc = await getDocumentProxy(pdf, {
        enableXfa: false,
        useSystemFonts: false,
        disableFontFace: true,
        stopAtErrors: false,
        // Sin avisos de fuentes: para sacar texto no hacen falta.
        verbosity: 0,
      });
    } catch (err) {
      throw new StudyPipelineError(
        'PDF_ILEGIBLE',
        false,
        (err as Error)?.name ?? 'Error',
      );
    }
    try {
      const pages: string[] = [];
      for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES); n++) {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        pages.push(toLines(content.items as TextItem[]));
      }
      return pages;
    } finally {
      await doc.cleanup();
    }
  }
}

/** Agrupa los pedazos por altura (de arriba hacia abajo) y de izquierda a derecha. */
export function toLines(items: TextItem[]): string {
  const rows = new Map<number, { x: number; str: string }[]>();
  for (const item of items) {
    if (!('str' in item) || item.str.length === 0) continue;
    const y = Math.round(item.transform[5]);
    const x = item.transform[4];
    // Dos pedazos a ±2 puntos de altura son del mismo renglón.
    const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
    const row = rows.get(key) ?? [];
    row.push({ x, str: item.str });
    rows.set(key, row);
  }
  return [...rows.entries()]
    .sort(([a], [b]) => b - a)
    .map(([, row]) =>
      row
        .sort((a, b) => a.x - b.x)
        .map((p) => p.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join('\n');
}
