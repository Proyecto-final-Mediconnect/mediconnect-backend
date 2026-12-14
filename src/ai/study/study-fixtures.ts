import type {
  KnownIdentities,
  RecognizedEntity,
} from '../pseudonymization/pseudonymizer';

/**
 * Estudios FICTICIOS para probar el borrador desde un PDF. Ninguna persona,
 * documento, matrícula, protocolo, teléfono ni laboratorio es real.
 *
 * Cada caso trae las páginas (renglones), lo que tiene que desaparecer antes de
 * ir al proveedor (`mustHide`), lo clínico que no se puede tapar (`mustKeep`) y
 * las entidades que encontraría un modelo ideal (para el reconocedor de mentira
 * de los tests). La evaluación con el modelo real (`ai-pipeline/`) arma el PDF
 * con `buildTextPdf` y usa los mismos casos.
 */
export interface StudyCase {
  name: string;
  known: KnownIdentities;
  pages: string[][];
  mustHide: string[];
  mustKeep: string[];
  entities: RecognizedEntity[];
}

export const STUDY_PATIENT: KnownIdentities = {
  patient: {
    firstName: 'Lucía',
    lastName: 'Fernández',
    dni: '30123456',
    email: 'lucia.fernandez@example.com',
    phone: '+54 9 351 555-0199',
    address: 'Avenida Colón 1234',
  },
  professional: {
    firstName: 'Martín',
    lastName: 'Gómez',
    email: 'martin.gomez@example.com',
    licenseNumber: 'MP 45123',
  },
};

const LAB_HEADER = 'LABORATORIO BIOQUÍMICO DEL SUR S.A.';
const LAB_FOOTER =
  'Calle Falsa 742 - Tel. 0291 455-1234 - www.labdelsur.example';

export const STUDY_CASES: StudyCase[] = [
  {
    name: 'hemograma y glucemia de dos páginas, con encabezado y pie',
    known: STUDY_PATIENT,
    pages: [
      [
        LAB_HEADER,
        'Paciente: FERNÁNDEZ, LUCÍA    DNI: 30.123.456',
        'Edad: 43 años    Sexo: F',
        'Obra social: OSDE 310    Afiliado: 61 234567 8',
        'Protocolo Nº 2026-004512',
        'Médico solicitante: Dr. Martín Gómez MP 45123',
        'Fecha: 03/11/2026',
        'HEMOGRAMA',
        'Hemoglobina 13,5 g/dL 12,0 - 16,0',
        'Hematocrito 41 % 36 - 46',
        'Leucocitos 7.500 /mm3 4.000 - 10.000',
        LAB_FOOTER,
        'Página 1 de 2',
      ],
      [
        LAB_HEADER,
        'QUÍMICA',
        'Glucemia 95 mg/dL 70 - 110',
        'Colesterol total 212 mg/dL hasta 200',
        'Observaciones: muestra de Lucía Fernández, ayuno de 12 horas. Derivada por la Dra. Sofía Ibarra (MN 98765).',
        'Validado por: Bioq. ANA RUIZ',
        LAB_FOOTER,
        'Página 2 de 2',
      ],
    ],
    mustHide: [
      'FERNÁNDEZ',
      'LUCÍA',
      'Lucía Fernández',
      '30.123.456',
      '2026-004512',
      'Martín Gómez',
      '45123',
      '61 234567 8',
      'OSDE',
      'Sofía Ibarra',
      '98765',
      'ANA RUIZ',
      '455-1234',
      'labdelsur',
      'Calle Falsa 742',
      'BIOQUÍMICO DEL SUR',
    ],
    mustKeep: [
      'Hemoglobina 13,5 g/dL 12,0 - 16,0',
      'Glucemia 95 mg/dL 70 - 110',
      'Leucocitos 7.500 /mm3 4.000 - 10.000',
      'Colesterol total 212 mg/dL hasta 200',
      'ayuno de 12 horas',
    ],
    entities: [{ kind: 'PERSONA', text: 'Sofía Ibarra' }],
  },
  {
    name: 'ecografía de una página, con el paciente nombrado en el informe',
    known: STUDY_PATIENT,
    pages: [
      [
        'Centro de Diagnóstico por Imágenes Ficticio',
        'Apellido y nombre: Fernández Lucía',
        'D.N.I. 30123456',
        'Solicitado por: Dr. Pedro Alonso',
        'ECOGRAFÍA ABDOMINAL',
        'Hígado de forma y tamaño conservados, ecoestructura homogénea.',
        'Vesícula biliar alitiásica, paredes de 2 mm.',
        'La paciente Lucía Fernández refiere dolor en hipocondrio derecho.',
        'Conclusión: estudio dentro de límites normales.',
        'Informó: Dr. Pedro Alonso M.N. 112233',
      ],
    ],
    mustHide: ['Fernández', 'Lucía', '30123456', 'Pedro Alonso', '112233'],
    mustKeep: [
      'ECOGRAFÍA ABDOMINAL',
      'Vesícula biliar alitiásica, paredes de 2 mm.',
      'dolor en hipocondrio derecho',
      'estudio dentro de límites normales',
    ],
    entities: [
      { kind: 'PERSONA', text: 'Pedro Alonso' },
      {
        kind: 'ORGANIZACION',
        text: 'Centro de Diagnóstico por Imágenes Ficticio',
      },
    ],
  },
  {
    // Caso real de una prueba (14/12): el modelo estiraba "Laboratorio
    // Hidalgo" al renglón de abajo y tapaba "Hemoglobina"; la matrícula con
    // punto de miles ("MP 4.512") quedaba a la vista.
    name: 'laboratorio de rutina con los resultados en renglones seguidos',
    known: STUDY_PATIENT,
    pages: [
      [
        'Laboratorio de rutina',
        'Paciente: Lucía Fernández - DNI 30.123.456',
        'Fecha: 02/09/2026 - Laboratorio Hidalgo',
        'Hemoglobina 14,8 g/dl - Leucocitos 6.900/mm3 - Plaquetas 248.000/mm3',
        'Glucemia 98 mg/dl - Creatinina 0,94 mg/dl - Urea 32 mg/dl',
        'Colesterol total 221 mg/dl - HDL 46 mg/dl - LDL 142 mg/dl',
        'GOT (AST) 28 U/L - GPT (ALT) 46 U/L - TSH 2,31 uUI/mL',
        'Bioq. Laura Pereyra - MP 4.512',
      ],
    ],
    mustHide: ['Fernández', 'Lucía', '30.123.456', 'Laura Pereyra', '4.512'],
    mustKeep: [
      'Hemoglobina 14,8 g/dl',
      'Glucemia 98 mg/dl',
      'Colesterol total 221 mg/dl',
      'GOT (AST) 28 U/L',
      'TSH 2,31 uUI/mL',
    ],
    entities: [
      { kind: 'ORGANIZACION', text: 'Laboratorio Hidalgo\nHemoglobina' },
      { kind: 'PERSONA', text: 'Laura Pereyra' },
      { kind: 'ORGANIZACION', text: 'AST' },
    ],
  },
];

/** Un estudio de OTRA persona (otro DNI): se rechaza aunque el nombre coincida. */
export const OTHER_PATIENT_PAGES: string[][] = [
  [
    'Paciente: FERNÁNDEZ, LUCÍA    DNI: 31.999.888',
    'Glucemia 101 mg/dL 70 - 110',
    'Colesterol total 180 mg/dL hasta 200',
  ],
];
