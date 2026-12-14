// Borrador de HC desde un PDF — evaluación con PDF FICTICIOS, sin proveedor.
//
//   cd ai-pipeline && npm ci && npm run eval:study-pdf
//
// Arma un PDF por cada caso de `src/ai/study/study-fixtures.ts`, le saca el
// texto con pdf.js (el mismo extractor del pipeline), comprueba que sea del
// paciente, recorta el encabezado y el pie y seudonimiza con el modelo de
// entidades real. Falla (código 1) si:
//   - algún identificador del caso queda en el texto que iría al proveedor;
//   - se tapó algún dato clínico que el borrador necesita;
//   - un escaneo (sin texto) no se reconoce como tal;
//   - el estudio de otra persona no se rechaza.
// Así el workflow falla antes de mergear una regresión. No llama a ningún
// proveedor de IA.
//
// `NER=off` usa un reconocedor vacío (sin bajar el modelo): solo para mirar el
// extractor y las capas 1 y 2 en local.

import { Pseudonymizer } from '../src/ai/pseudonymization/pseudonymizer';
import type { EntityRecognizer } from '../src/ai/pseudonymization/pseudonymizer';
import {
  OTHER_PATIENT_PAGES,
  STUDY_CASES,
} from '../src/ai/study/study-fixtures';
import {
  hasReadableText,
  matchPatient,
  STUDY_PATTERNS,
  trimStudyText,
} from '../src/ai/study/study-text';
import { buildScannedPdf, buildTextPdf } from '../src/ai/study/test-pdf';
import { PdfJsTextExtractor } from './pdf-text';

const recognizer: EntityRecognizer =
  process.env.NER === 'off'
    ? { recognize: () => Promise.resolve([]) }
    : await (
        await import('./transformers-recognizer')
      ).TransformersRecognizer.load();
const pseudonymizer = new Pseudonymizer(recognizer);
const pdf = new PdfJsTextExtractor();
const failures: string[] = [];

for (const testCase of STUDY_CASES) {
  const pages = await pdf.extract(new Uint8Array(buildTextPdf(testCase.pages)));
  const patient = testCase.known.patient;
  const match = matchPatient(pages, patient);
  if (!match.ok) {
    failures.push(`${testCase.name}: no reconoció al paciente`);
    continue;
  }
  const { body } = trimStudyText(pages);
  const { text, table } = await pseudonymizer.pseudonymize(
    body,
    testCase.known,
    STUDY_PATTERNS,
  );
  const leaked = testCase.mustHide.filter((v) => text.includes(v));
  const covered = testCase.mustKeep.filter((v) => !text.includes(v));
  const ok = leaked.length === 0 && covered.length === 0;
  console.log(`\n${ok ? 'OK ' : 'MAL'} ${testCase.name} (por ${match.by})`);
  console.log(`    marcadores: ${JSON.stringify(table.summary())}`);
  if (leaked.length > 0) {
    // Son datos ficticios: se pueden mostrar.
    console.log(`    quedaron a la vista: ${leaked.join(' | ')}`);
    failures.push(`${testCase.name}: ${leaked.length} a la vista`);
  }
  if (covered.length > 0) {
    console.log(`    datos clínicos tapados: ${covered.join(' | ')}`);
    failures.push(`${testCase.name}: ${covered.length} datos clínicos tapados`);
  }
  if (process.env.SHOW_TEXT === '1') console.log(`\n${text}\n`);
}

const scanned = await pdf.extract(new Uint8Array(buildScannedPdf()));
console.log(`\n${hasReadableText(scanned) ? 'MAL' : 'OK '} escaneo sin texto`);
if (hasReadableText(scanned)) failures.push('el escaneo parece tener texto');

const other = await pdf.extract(
  new Uint8Array(buildTextPdf(OTHER_PATIENT_PAGES)),
);
const otherMatch = matchPatient(other, STUDY_CASES[0].known.patient);
console.log(`${otherMatch.ok ? 'MAL' : 'OK '} estudio de otra persona`);
if (otherMatch.ok) failures.push('aceptó el estudio de otra persona');

if (failures.length > 0) {
  console.error(
    `\n❌ ${failures.length} problema(s):\n- ${failures.join('\n- ')}`,
  );
  process.exit(1);
}
console.log(
  '\n✅ Ningún identificador a la vista y ningún dato clínico tapado.',
);
