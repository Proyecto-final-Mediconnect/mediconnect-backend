/**
 * La URL de la web (ENG-230), en un solo lugar.
 *
 * Antes cada uso tenía su propio `process.env.WEB_ORIGIN ?? 'http://localhost:5173'`
 * (CORS, la página de email confirmado, los links de recuperación). En
 * producción eso era una falla silenciosa: sin la variable, CORS y los mails
 * apuntaban a localhost y nadie se enteraba.
 *
 * Ahora `env.validation.ts` no deja arrancar producción sin `WEB_ORIGIN`, y el
 * fallback a localhost queda solo para desarrollo y tests.
 */
export const DEV_WEB_ORIGIN = 'http://localhost:5173';

/** La web, sin la barra final. */
export function webOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.WEB_ORIGIN?.trim();
  if (configured) return configured.replace(/\/+$/, '');

  // No debería pasar: la validación del arranque ya lo impide. Si igual pasa
  // (alguien saltea `validate`), mejor fallar que mandar mails a localhost.
  if (env.NODE_ENV === 'production') {
    throw new Error('Falta WEB_ORIGIN en producción.');
  }
  return DEV_WEB_ORIGIN;
}
