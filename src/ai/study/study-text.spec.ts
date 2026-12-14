import { foldText } from '../pseudonymization/text-match';
import { OTHER_PATIENT_PAGES, STUDY_CASES } from './study-fixtures';
import {
  hasReadableText,
  matchPatient,
  STUDY_PATTERNS,
  trimStudyText,
} from './study-text';

/** Las páginas como las devuelve el extractor: un texto por página. */
const asText = (pages: string[][]) => pages.map((lines) => lines.join('\n'));

const LUCIA = { firstName: 'Lucía', lastName: 'Fernández', dni: '30123456' };

describe('matchPatient', () => {
  it('test_should_match_by_dni_given_dotted_dni_in_study', () => {
    expect(matchPatient(asText(STUDY_CASES[0].pages), LUCIA)).toEqual({
      ok: true,
      by: 'DNI',
    });
  });

  it('test_should_reject_given_other_labeled_dni_even_if_name_matches', () => {
    expect(matchPatient(asText(OTHER_PATIENT_PAGES), LUCIA)).toEqual({
      ok: false,
      reason: 'OTRO_DNI',
    });
  });

  it('test_should_match_by_name_given_no_dni_in_study', () => {
    const pages = [['Paciente: FERNANDEZ LUCIA', 'Glucemia 95 mg/dL']];
    expect(matchPatient(asText(pages), LUCIA)).toEqual({
      ok: true,
      by: 'NOMBRE',
    });
  });

  it('test_should_reject_given_only_last_name_matches', () => {
    const pages = [['Paciente: Fernández, Roberto', 'Glucemia 95 mg/dL']];
    expect(matchPatient(asText(pages), LUCIA)).toEqual({
      ok: false,
      reason: 'SIN_COINCIDENCIA',
    });
  });

  it('test_should_not_match_dni_inside_a_longer_number', () => {
    const pages = [['Protocolo 9930123456', 'Glucemia 95 mg/dL']];
    expect(matchPatient(asText(pages), LUCIA).ok).toBe(false);
  });

  it('test_should_match_by_name_given_patient_without_dni_and_other_dni', () => {
    const pages = [['Paciente: Lucía Fernández DNI 31.999.888']];
    expect(
      matchPatient(asText(pages), {
        firstName: 'Lucía',
        lastName: 'Fernández',
      }),
    ).toEqual({ ok: true, by: 'NOMBRE' });
  });
});

describe('trimStudyText', () => {
  it('test_should_drop_header_footer_and_labeled_lines', () => {
    const { body, removedLines } = trimStudyText(
      STUDY_CASES[0].pages.map((lines) => lines.join('\n')),
    );
    expect(body).toContain('Hemoglobina 13,5 g/dL 12,0 - 16,0');
    expect(body).toContain('Glucemia 95 mg/dL 70 - 110');
    for (const gone of [
      'LABORATORIO',
      'DNI',
      'Afiliado',
      'Protocolo',
      'solicitante',
      'www.',
      'Página',
      'Validado',
    ]) {
      expect(body).not.toContain(gone);
    }
    expect(removedLines).toBeGreaterThan(8);
  });

  it('test_should_keep_single_page_lines_given_one_page', () => {
    const { body } = trimStudyText(['ECOGRAFÍA\nHígado normal.']);
    expect(body).toBe('ECOGRAFÍA\nHígado normal.');
  });
});

describe('hasReadableText', () => {
  it('test_should_be_false_given_scanned_pdf_without_text', () => {
    expect(hasReadableText(['', '  \n '])).toBe(false);
  });

  it('test_should_be_true_given_a_report', () => {
    expect(hasReadableText(STUDY_CASES[0].pages.map((p) => p.join('\n')))).toBe(
      true,
    );
  });
});

describe('STUDY_PATTERNS', () => {
  const masked = (text: string) => {
    let out = text;
    for (const [kind, pattern] of STUDY_PATTERNS) {
      out = out.replace(pattern, `[${kind}]`);
    }
    return out;
  };

  it.each([
    ['Protocolo Nº 2026-004512', 'Protocolo Nº [PROTOCOLO]'],
    ['Orden: 778812', 'Orden: [PROTOCOLO]'],
    ['Historia clínica 45123', 'Historia clínica [PROTOCOLO]'],
    ['Dr. Pérez M.N. 112233', 'Dr. [PERSONA] [MATRICULA]'],
    ['MP 4512', '[MATRICULA]'],
    ['Bioq. Laura Pereyra - MP 4.512', 'Bioq. [PERSONA] - [MATRICULA]'],
    ['Matrícula 33210', '[MATRICULA]'],
    ['Médico solicitante: Dr. Juan Pérez', 'Médico solicitante: [PERSONA]'],
    ['Validado por: Bioq. ANA RUIZ', 'Validado por: [PERSONA]'],
    ['Derivada por la Dra. Sofía Ibarra.', 'Derivada por la Dra. [PERSONA].'],
    ['Informó: Dr. Pedro Alonso', 'Informó: [PERSONA]'],
  ])('test_should_mask_%s', (input, expected) => {
    expect(masked(input)).toBe(expected);
  });

  it.each([
    'Hemoglobina 13,5 g/dL 12,0 - 16,0',
    'Glucemia 95 mg/dL 70 - 110',
    'Control en 3 meses',
    'Orden de los factores',
  ])('test_should_keep_clinical_text_%s', (input) => {
    expect(masked(input)).toBe(input);
  });

  it('test_should_run_in_linear_time_given_adversarial_input', () => {
    const N = 100_000;
    const adversarial = [
      'a'.repeat(N),
      `protocolo ${'1-'.repeat(N / 2)}`,
      `mat ${'1'.repeat(N)}`,
      `Solicitado por: ${'Abc '.repeat(N / 4)}`,
      `Solicitado por ${' '.repeat(N)}x`,
      `Dr. ${'Ab '.repeat(N / 3)}`,
      `DNI ${'1.'.repeat(N / 2)}`,
    ];
    const started = Date.now();
    for (const text of adversarial) {
      masked(text);
      trimStudyText([text]);
      matchPatient([text], LUCIA);
    }
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('test_should_fold_labels_without_accents', () => {
    expect(foldText('Médico Solicitante')).toBe('medico solicitante');
  });
});
