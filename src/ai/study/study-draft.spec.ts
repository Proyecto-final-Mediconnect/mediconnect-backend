import {
  countUnverified,
  parseReviewedStudyDraft,
  parseStudyDraft,
  renderStudyEntry,
  reviewStudyDraft,
  type StudyDraft,
} from './study-draft';

const DRAFT: StudyDraft = {
  studyType: 'Hemograma',
  date: '03/11/2026',
  institution: '',
  results: [
    {
      analyte: 'Hemoglobina',
      value: '13,5',
      unit: 'g/dL',
      referenceRange: '12,0 - 16,0',
    },
  ],
  conclusion: '',
};

describe('parseStudyDraft', () => {
  it('test_should_accept_and_trim_valid_draft', () => {
    expect(parseStudyDraft({ ...DRAFT, studyType: '  Hemograma ' })).toEqual(
      DRAFT,
    );
  });

  it.each([
    ['campo de más', { ...DRAFT, extra: 'x' }],
    ['campo de menos', { studyType: 'x', date: '', results: [] }],
    ['valor que no es texto', { ...DRAFT, date: 3 }],
    [
      'resultado con campo de más',
      { ...DRAFT, results: [{ ...DRAFT.results[0], nota: 'x' }] },
    ],
    ['tipo demasiado largo', { ...DRAFT, studyType: 'x'.repeat(201) }],
    [
      'demasiados resultados',
      { ...DRAFT, results: Array(101).fill(DRAFT.results[0]) },
    ],
    ['no es objeto', 'Hemograma'],
    ['institución que no es texto', { ...DRAFT, institution: 3 }],
  ])('test_should_reject_given_%s', (_, value) => {
    expect(parseStudyDraft(value)).toBeNull();
  });
});

describe('parseStudyDraft con la institución (ENG-269)', () => {
  it('test_should_read_stored_draft_without_institution_as_empty', () => {
    const { institution, ...old } = DRAFT;
    expect(institution).toBe('');
    expect(parseStudyDraft(old)).toEqual(DRAFT);
  });

  it('test_should_keep_institution_given_model_found_it', () => {
    expect(
      parseStudyDraft({ ...DRAFT, institution: ' Laboratorio Hidalgo ' }),
    ).toEqual({ ...DRAFT, institution: 'Laboratorio Hidalgo' });
  });
});

describe('reviewStudyDraft', () => {
  const SOURCE = 'Fecha: 03/11/2026\nHemoglobina   13,5 g/dL\n12,0 - 16,0';

  it('test_should_not_flag_values_present_verbatim_ignoring_spaces', () => {
    const reviewed = reviewStudyDraft(DRAFT, SOURCE);
    expect(reviewed.results[0].unverified).toEqual([]);
    expect(reviewed.unverified).toEqual(['studyType']);
  });

  it('test_should_flag_value_not_in_source', () => {
    const reviewed = reviewStudyDraft(
      {
        ...DRAFT,
        results: [{ ...DRAFT.results[0], value: '13.5', unit: 'mg/dL' }],
      },
      SOURCE,
    );
    expect(reviewed.results[0].unverified).toEqual(['value', 'unit']);
    expect(countUnverified(reviewed)).toBe(3);
  });

  it('test_should_roundtrip_flags_when_stored', () => {
    const reviewed = reviewStudyDraft(DRAFT, SOURCE);
    expect(
      parseReviewedStudyDraft(JSON.parse(JSON.stringify(reviewed))),
    ).toEqual(reviewed);
  });
});

describe('renderStudyEntry', () => {
  it('test_should_render_results_and_conclusion_as_findings', () => {
    expect(
      renderStudyEntry({ ...DRAFT, conclusion: 'Dentro de rango.' }),
    ).toEqual({
      reason: 'Estudio: Hemograma (03/11/2026)',
      findings:
        '- Hemoglobina: 13,5 g/dL (ref.: 12,0 - 16,0)\n\nConclusión: Dentro de rango.',
    });
  });

  it('test_should_show_institution_in_reason_given_one', () => {
    expect(
      renderStudyEntry({ ...DRAFT, institution: 'Laboratorio Hidalgo' }).reason,
    ).toBe('Estudio: Hemograma (03/11/2026) · Laboratorio Hidalgo');
  });

  it('test_should_flag_institution_not_in_source', () => {
    const reviewed = reviewStudyDraft(
      { ...DRAFT, institution: 'Laboratorio Hidalgo' },
      'Fecha: 03/11/2026\nHemoglobina 13,5 g/dL 12,0 - 16,0',
    );
    expect(reviewed.unverified).toContain('institution');
  });

  it('test_should_omit_findings_given_no_results_nor_conclusion', () => {
    expect(
      renderStudyEntry({ ...DRAFT, date: '', results: [], conclusion: '' }),
    ).toEqual({ reason: 'Estudio: Hemograma' });
  });
});

describe('reviewStudyDraft como palabra entera', () => {
  it('test_should_flag_value_only_found_inside_a_longer_number', () => {
    const reviewed = reviewStudyDraft(
      { ...DRAFT, results: [{ ...DRAFT.results[0], value: '98' }] },
      'MN 98765 Hemoglobina 13,5 g/dL 12,0 - 16,0',
    );
    expect(reviewed.results[0].unverified).toEqual(['value']);
  });
});
