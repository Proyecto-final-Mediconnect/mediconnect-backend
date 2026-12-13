/**
 * PDF mínimos para las pruebas, armados a mano: una página por arreglo de
 * renglones, con Helvetica y WinAnsiEncoding (tildes y eñes). Sin dependencias.
 *
 * Solo para estudios FICTICIOS (`study-fixtures.ts`): no hay PDF reales en el
 * repo.
 */

function escapePdfText(line: string): string {
  return line.replace(/[\\()]/g, (c) => `\\${c}`);
}

function assemble(objects: string[]): Buffer {
  // latin1: cada carácter es un byte, así los offsets del xref son exactos.
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function stream(content: string): string {
  return `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
}

/** Un PDF con texto: cada página, sus renglones de arriba hacia abajo. */
export function buildTextPdf(pages: string[][]): Buffer {
  const objects: string[] = [];
  const pageRefs: number[] = [];
  // 1 catálogo, 2 páginas, 3 fuente; después, página y contenido de a pares.
  pages.forEach((_, i) => pageRefs.push(4 + i * 2));
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(
    `<< /Type /Pages /Kids [${pageRefs.map((r) => `${r} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  );
  objects.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  for (const [i, lines] of pages.entries()) {
    const content = [
      'BT',
      '/F1 10 Tf',
      '14 TL',
      '50 800 Td',
      ...lines.map((line) => `(${escapePdfText(line)}) Tj T*`),
      'ET',
    ].join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
    );
    objects.push(stream(content));
  }
  return assemble(objects);
}

/** Un "escaneo": una página con un dibujo y sin texto. */
export function buildScannedPdf(): Buffer {
  return assemble([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
    stream('0.5 g\n50 50 495 742 re\nf'),
  ]);
}
