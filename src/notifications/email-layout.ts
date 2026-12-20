/**
 * La plantilla de todos los mails que manda el backend: turnos, avisos, cobros
 * y cuenta profesional. Es la misma de los mails de cuenta que manda Supabase
 * (`supabase/templates/*.html`): si cambia una, hay que cambiar la otra.
 *
 * Tablas y estilos en línea a propósito: Outlook y Gmail ignoran buena parte
 * del CSS moderno.
 *
 * Todo lo que recibe se escapa acá adentro, porque los nombres y los motivos
 * los cargan los propios usuarios.
 */

/** Fija y no `WEB_ORIGIN`: el logo tiene que verse también desde un entorno local. */
const LOGO_URL = 'https://www.mediconnect.com.ar/logo-horizontal-light.png';

const SANS = 'font-family:Arial,Helvetica,sans-serif;';

export interface EmailLayout {
  /** Línea chica en mayúsculas arriba del título. */
  eyebrow: string;
  title: string;
  greeting: string;
  paragraphs: string[];
  /** Recuadro con los datos del turno: "Día", "Hora"… */
  details?: { label: string; value: string }[];
  /** Lo que va después del recuadro. */
  closing?: string[];
  /** Botón principal. */
  action?: { label: string; url: string } | null;
  /** Botón secundario, con borde. */
  secondaryAction?: { label: string; url: string } | null;
  /** Aclaración en gris, abajo de todo. */
  note?: string | null;
}

export function renderEmailLayout(layout: EmailLayout): string {
  const { eyebrow, title, greeting, paragraphs, details, note } = layout;
  const buttons = [
    layout.action ? button(layout.action, 'primary') : '',
    layout.secondaryAction ? button(layout.secondaryAction, 'secondary') : '',
  ].join('');

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f8fa;">
  <!-- Texto de vista previa en la bandeja de entrada (no se ve en el mail). -->
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(paragraphs[0] ?? title)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f8fa;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e3ebee;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background-color:#072d3d;padding:26px 36px;">
              <img src="${LOGO_URL}" width="188" height="24" alt="MediConnect" style="display:block;border:0;outline:none;text-decoration:none;height:24px;width:188px;color:#ffffff;${SANS}font-size:20px;font-weight:bold;">
            </td>
          </tr>
          <tr>
            <td style="padding:36px 36px 32px;">
              <p style="margin:0 0 10px;${SANS}font-size:11px;line-height:16px;letter-spacing:1.6px;text-transform:uppercase;font-weight:bold;color:#0e7c7b;">${escapeHtml(eyebrow)}</p>
              <h1 style="margin:0 0 20px;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:34px;font-weight:normal;color:#0b4f6c;">${escapeHtml(title)}</h1>
              ${[greeting, ...paragraphs].map(paragraph).join('')}
              ${details?.length ? detailsBox(details) : ''}
              ${(layout.closing ?? []).map(paragraph).join('')}
              ${buttons}
              ${
                note
                  ? `<p style="margin:28px 0 0;padding-top:18px;border-top:1px solid #eef3f5;${SANS}font-size:13px;line-height:20px;color:#64748b;">${escapeHtml(note)}</p>`
                  : ''
              }
            </td>
          </tr>
        </table>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
          <tr>
            <td align="center" style="padding:20px 24px 0;${SANS}font-size:12px;line-height:19px;color:#64748b;">
              MediConnect &middot; Turnos, videoconsultas e historia clínica en un solo lugar.<br>
              Proyecto final de Ingeniería en Sistemas &middot; UTN Facultad Regional Córdoba.<br>
              Este mail es automático: no hace falta que lo respondas.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function paragraph(text: string): string {
  return `<p style="margin:0 0 14px;${SANS}font-size:15px;line-height:25px;color:#1e293b;">${escapeHtml(text)}</p>`;
}

function detailsBox(details: { label: string; value: string }[]): string {
  const rows = details
    .map(
      ({ label, value }) => `<tr>
                  <td valign="top" style="padding:5px 16px 5px 0;${SANS}font-size:14px;line-height:22px;color:#0e7c7b;font-weight:bold;white-space:nowrap;">${escapeHtml(label)}</td>
                  <td valign="top" width="100%" style="padding:5px 0;${SANS}font-size:14px;line-height:22px;color:#1e293b;">${escapeHtml(value)}</td>
                </tr>`,
    )
    .join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 14px;background-color:#eef6f5;border-radius:10px;">
                <tr><td style="padding:13px 20px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>
                </td></tr>
              </table>`;
}

function button(
  { label, url }: { label: string; url: string },
  kind: 'primary' | 'secondary',
): string {
  const [background, color, border] =
    kind === 'primary'
      ? ['#0b4f6c', '#ffffff', '#0b4f6c']
      : ['#ffffff', '#0b4f6c', '#b9ccd5'];
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:14px;">
                <tr>
                  <td align="center" bgcolor="${background}" style="border-radius:9px;border:1px solid ${border};">
                    <a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:13px 27px;${SANS}font-size:15px;line-height:20px;font-weight:bold;color:${color};text-decoration:none;border-radius:9px;">${escapeHtml(label)}</a>
                  </td>
                </tr>
              </table>`;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
