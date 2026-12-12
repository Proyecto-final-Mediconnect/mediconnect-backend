import type { LicenseCheckQuery } from './license-registry';
import { UnavailableLicenseRegistry } from './license-registry';
import { RefepsLicenseRegistry } from './refeps-license-registry';

const QUERY: LicenseCheckQuery = {
  dni: '30123456',
  lastName: 'García',
  licenseNumber: 'MP 45120',
  jurisdiction: 'CORDOBA',
};

const MATRICULA = {
  matricula: '45120',
  jurisdiccion: 'Córdoba',
  provincia: 'Córdoba',
  estado: 'Habilitado',
  profesion: 'Médico',
};

function ok(
  overrides: Record<string, unknown> = {},
  matriculas: unknown = [MATRICULA],
) {
  return JSON.stringify({
    resultado: 'OK',
    apellido: 'GARCIA',
    nombre: 'ANA',
    matriculas: { matricula: matriculas },
    ...overrides,
  });
}

function setup(body: string | Error, status = 200) {
  const registry = new RefepsLicenseRegistry('usuario-sisa', 'clave-secreta');
  const fetchFn = jest.fn(() =>
    body instanceof Error
      ? Promise.reject(body)
      : Promise.resolve(new Response(body, { status })),
  );
  registry.fetchFn = fetchFn;
  return { registry, fetchFn };
}

describe('RefepsLicenseRegistry (ENG-244)', () => {
  it('test_should_report_match_given_refeps_ok_with_same_license_and_jurisdiction', async () => {
    const { registry, fetchFn } = setup(ok());

    await expect(registry.check(QUERY)).resolves.toEqual({
      outcome: 'COINCIDE',
      mismatches: [],
      reason: null,
    });

    const url = (fetchFn.mock.calls[0] as unknown as [URL])[0];
    expect(url.origin + url.pathname).toBe(
      'https://sisa.msal.gov.ar/sisa/services/rest/profesional/obtener',
    );
    expect(url.searchParams.get('nrodoc')).toBe('30123456');
    expect(url.searchParams.get('usuario')).toBe('usuario-sisa');
  });

  it('test_should_report_match_given_single_license_as_object_and_wrapped_response', async () => {
    const { registry } = setup(
      JSON.stringify({ Profesional: JSON.parse(ok({}, MATRICULA)) as unknown }),
    );

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      outcome: 'COINCIDE',
    });
  });

  it('test_should_report_mismatch_given_refeps_license_not_enabled', async () => {
    const { registry } = setup(
      ok({}, [{ ...MATRICULA, estado: 'No Habilitado' }]),
    );

    await expect(registry.check(QUERY)).resolves.toEqual({
      outcome: 'NO_COINCIDE',
      mismatches: ['NO_HABILITADA'],
      reason: null,
    });
  });

  it('test_should_report_mismatch_given_license_from_another_jurisdiction', async () => {
    const { registry } = setup(
      ok({}, [
        { ...MATRICULA, jurisdiccion: 'Santa Fe', provincia: 'Santa Fe' },
      ]),
    );

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      mismatches: ['JURISDICCION'],
    });
  });

  it('test_should_report_mismatch_given_other_license_number_and_last_name', async () => {
    const { registry } = setup(
      ok({ apellido: 'PEREZ' }, [{ ...MATRICULA, matricula: '99999' }]),
    );

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      outcome: 'NO_COINCIDE',
      mismatches: ['MATRICULA', 'APELLIDO'],
    });
  });

  it('test_should_not_treat_caba_as_buenos_aires_province', async () => {
    const { registry } = setup(
      ok({}, [
        { ...MATRICULA, jurisdiccion: 'Ciudad Autónoma de Buenos Aires' },
      ]),
    );

    await expect(
      registry.check({ ...QUERY, jurisdiction: 'BUENOS_AIRES' }),
    ).resolves.toMatchObject({ mismatches: ['JURISDICCION'] });
    await expect(
      registry.check({ ...QUERY, jurisdiction: 'CABA' }),
    ).resolves.toMatchObject({ outcome: 'COINCIDE' });
  });

  it('test_should_report_unknown_state_not_disabled_given_unknown_license_state', async () => {
    const { registry } = setup(ok({}, [{ ...MATRICULA, estado: 'X' }]));

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      mismatches: ['ESTADO_DESCONOCIDO'],
    });
  });

  it('test_should_report_unknown_state_given_no_estado_nor_vigente', async () => {
    const { registry } = setup(
      ok({}, [{ ...MATRICULA, estado: undefined, vigente: undefined }]),
    );

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      mismatches: ['ESTADO_DESCONOCIDO'],
    });
  });

  it.each([
    [{ estado: true }],
    [{ estado: undefined, vigente: true }],
    [{ estado: 'Matriculado', vigente: true }],
    [{ estado: 'S' }],
  ])(
    'test_should_report_match_given_enabled_state_as_boolean_or_letter %#',
    async (overrides) => {
      const { registry } = setup(ok({}, [{ ...MATRICULA, ...overrides }]));

      await expect(registry.check(QUERY)).resolves.toMatchObject({
        outcome: 'COINCIDE',
      });
    },
  );

  it.each([
    [{ estado: false }],
    [{ estado: undefined, vigente: false }],
    [{ estado: 'No vigente' }],
    [{ estado: 'Inhabilitado' }],
    [{ estado: 'Dado de baja' }],
    [{ estado: 'Suspendida' }],
  ])(
    'test_should_report_not_enabled_given_recognized_negative_state %#',
    async (overrides) => {
      const { registry } = setup(ok({}, [{ ...MATRICULA, ...overrides }]));

      await expect(registry.check(QUERY)).resolves.toMatchObject({
        outcome: 'NO_COINCIDE',
        mismatches: ['NO_HABILITADA'],
      });
    },
  );

  it.each([
    ['García', 'GARCIA LOPEZ', true],
    ['García López', 'GARCIA', true],
    ['De la Fuente', 'FUENTE', true],
    ['De', 'DE LA FUENTE', false],
    ['Li', 'LOPEZ LIMA', false],
    ['Lima', 'LI', false],
  ])(
    'test_should_compare_last_name_by_whole_words_given_%s_and_%s',
    async (lastName, apellido, matches) => {
      const { registry } = setup(ok({ apellido }));

      const result = await registry.check({ ...QUERY, lastName });

      expect(result.mismatches.includes('APELLIDO')).toBe(!matches);
    },
  );

  it('test_should_report_not_found_given_refeps_without_record', async () => {
    const { registry } = setup(
      JSON.stringify({ resultado: 'REGISTRO NO ENCONTRADO' }),
    );

    await expect(registry.check(QUERY)).resolves.toEqual({
      outcome: 'NO_FIGURA',
      mismatches: [],
      reason: null,
    });
  });

  it.each([
    ['ERROR_AUTENTICACION', 'AUTENTICACION'],
    ['NO_TIENE_QUOTA_DISPONIBLE', 'CUOTA'],
    ['ERROR', 'ERROR'],
    ['ALGO_NUEVO', 'FORMATO'],
  ])(
    'test_should_report_unavailable_given_refeps_%s',
    async (resultado, reason) => {
      const { registry } = setup(JSON.stringify({ resultado }));

      await expect(registry.check(QUERY)).resolves.toEqual({
        outcome: 'NO_DISPONIBLE',
        mismatches: [],
        reason,
      });
    },
  );

  it('test_should_report_unavailable_given_refeps_authentication_error_in_xml', async () => {
    // Lo que devolvió el servicio en la prueba del ADR-021, sin credenciales.
    const { registry } = setup(
      '<Profesional><resultado>ERROR_AUTENTICACION</resultado></Profesional>',
    );

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      reason: 'AUTENTICACION',
    });
  });

  it('test_should_report_unavailable_given_ok_in_xml_we_cannot_read_yet', async () => {
    const { registry } = setup(
      '<Profesional><resultado>OK</resultado></Profesional>',
    );

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      reason: 'FORMATO',
    });
  });

  it.each([
    [429, 'CUOTA'],
    [502, 'ERROR'],
    [500, 'ERROR'],
  ])('test_should_report_unavailable_given_http_%s', async (status, reason) => {
    const { registry } = setup('<html>Bad Gateway</html>', status);

    await expect(registry.check(QUERY)).resolves.toEqual({
      outcome: 'NO_DISPONIBLE',
      mismatches: [],
      reason,
    });
  });

  it('test_should_report_unavailable_given_refeps_timeout', async () => {
    const timeout = new Error('timeout');
    timeout.name = 'TimeoutError';
    const { registry } = setup(timeout);

    await expect(registry.check(QUERY)).resolves.toMatchObject({
      reason: 'TIMEOUT',
    });
  });

  it('test_should_not_log_credentials_given_network_failure', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const error = new TypeError('fetch failed clave-secreta');
    const { registry } = setup(error);
    const logger = (registry as unknown as { logger: { warn: jest.Mock } })
      .logger;
    const spy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await registry.check(QUERY);

    expect(JSON.stringify(spy.mock.calls)).not.toContain('clave-secreta');
    warn.mockRestore();
  });
});

describe('UnavailableLicenseRegistry (ENG-244)', () => {
  it('test_should_report_unavailable_given_no_sisa_credentials', async () => {
    await expect(new UnavailableLicenseRegistry().check()).resolves.toEqual({
      outcome: 'NO_DISPONIBLE',
      mismatches: [],
      reason: 'SIN_CREDENCIALES',
    });
  });
});
