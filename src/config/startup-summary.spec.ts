import { startupSummary } from './startup-summary';

const base = { NODE_ENV: 'production', WEB_ORIGIN: 'https://web.example.com/' };

function linea(env: NodeJS.ProcessEnv, prefijo: string): string | undefined {
  return startupSummary(env).find((l) => l.startsWith(prefijo));
}

describe('startupSummary (ENG-230)', () => {
  it('muestra la web sin la barra final', () => {
    expect(linea(base, 'Web:')).toBe('Web: https://web.example.com');
  });

  describe('MercadoPago', () => {
    it('sin token dice que los pagos están deshabilitados', () => {
      expect(linea(base, 'MercadoPago:')).toMatch(/pagos deshabilitados/);
    });

    it('con MERCADOPAGO_SANDBOX=true es sandbox aunque el token sea APP_USR-', () => {
      const env = {
        ...base,
        MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-123',
        MERCADOPAGO_SANDBOX: 'true',
      };
      expect(linea(env, 'MercadoPago:')).toBe(
        'MercadoPago: sandbox (MERCADOPAGO_SANDBOX)',
      );
    });

    it('con MERCADOPAGO_SANDBOX=false avisa que cobra de verdad', () => {
      const env = {
        ...base,
        MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-123',
        MERCADOPAGO_SANDBOX: 'false',
      };
      expect(linea(env, 'MercadoPago:')).toMatch(/COBROS REALES/);
    });

    it('sin MERCADOPAGO_SANDBOX lo deduce del token y lo dice', () => {
      const env = { ...base, MERCADOPAGO_ACCESS_TOKEN: 'TEST-123' };
      expect(linea(env, 'MercadoPago:')).toBe(
        'MercadoPago: sandbox (deducido del token)',
      );
    });
  });

  it('dice si se exige el consentimiento legal', () => {
    expect(
      linea({ ...base, LEGAL_ENFORCEMENT: 'true' }, 'Consentimiento'),
    ).toMatch(/exigido$/);
    expect(
      linea({ ...base, LEGAL_ENFORCEMENT: 'false' }, 'Consentimiento'),
    ).toMatch(/NO exigido/);
  });

  describe('emails', () => {
    it('sin credenciales están apagados', () => {
      expect(linea(base, 'Emails:')).toMatch(/apagados/);
    });

    it('con el remitente de prueba de Resend avisa que no le llegan a nadie más', () => {
      const env = {
        ...base,
        RESEND_API_KEY: 're_x',
        EMAIL_FROM: 'MediConnect <onboarding@resend.dev>',
      };
      expect(linea(env, 'Emails:')).toMatch(/solo llegan a la casilla dueña/);
    });

    it('con dominio propio muestra el remitente', () => {
      const env = {
        ...base,
        RESEND_API_KEY: 're_x',
        EMAIL_FROM: 'MediConnect <turnos@mediconnect.ar>',
      };
      expect(linea(env, 'Emails:')).toBe(
        'Emails: remitente MediConnect <turnos@mediconnect.ar>',
      );
    });
  });

  it('no muestra secretos', () => {
    const env = {
      ...base,
      MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-secreto',
      MERCADOPAGO_SANDBOX: 'true',
      RESEND_API_KEY: 're_secreto',
      EMAIL_FROM: 'turnos@mediconnect.ar',
    };
    expect(startupSummary(env).join('\n')).not.toMatch(/secreto/);
  });
});
