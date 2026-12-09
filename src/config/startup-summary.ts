import { webOrigin } from './web-origin';

/**
 * Lo que conviene ver en el log de Render apenas arranca el backend (ENG-230):
 * si cobra de verdad o de mentira, si exige los términos, si los mails salen y
 * adónde apuntan los links. Son las configuraciones que, mal puestas, no dan
 * ningún error: solo se notan cuando ya pasó algo.
 *
 * No incluye secretos: solo modos y la URL pública de la web.
 */
export function startupSummary(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    `Web: ${webOrigin(env)}`,
    `MercadoPago: ${mercadoPagoMode(env)}`,
    `Consentimiento legal: ${
      env.LEGAL_ENFORCEMENT === 'true' ? 'exigido' : 'NO exigido'
    }`,
    `Emails: ${emailMode(env)}`,
  ];
}

/** Misma regla que `MercadoPagoService.isSandbox`. */
function mercadoPagoMode(env: NodeJS.ProcessEnv): string {
  const token = env.MERCADOPAGO_ACCESS_TOKEN;
  if (!token) return 'sin credenciales (pagos deshabilitados)';

  const explicito = env.MERCADOPAGO_SANDBOX;
  const sandbox =
    explicito !== undefined && explicito !== ''
      ? explicito === 'true'
      : token.startsWith('TEST-');
  const origen =
    explicito !== undefined && explicito !== ''
      ? 'MERCADOPAGO_SANDBOX'
      : 'deducido del token';
  return `${sandbox ? 'sandbox' : 'COBROS REALES'} (${origen})`;
}

function emailMode(env: NodeJS.ProcessEnv): string {
  const from = env.EMAIL_FROM?.trim();
  if (!env.RESEND_API_KEY || !from) {
    return 'apagados (falta RESEND_API_KEY o EMAIL_FROM)';
  }
  // El remitente de prueba de Resend solo entrega a la casilla dueña de la
  // cuenta: los mails "salen" pero no le llegan a ningún paciente.
  if (from.includes('@resend.dev')) {
    return `remitente de prueba (${from}): solo llegan a la casilla dueña de la cuenta de Resend`;
  }
  return `remitente ${from}`;
}
