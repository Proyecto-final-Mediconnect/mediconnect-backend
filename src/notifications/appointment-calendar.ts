/**
 * ENG-193 — El turno como evento de calendario: archivo iCalendar (RFC 5545) y
 * link de plantilla de Google. Lleva solo la contraparte, la fecha y el link:
 * ningún dato clínico.
 */
export interface CalendarEvent {
  appointmentId: string;
  counterpart: string;
  scheduledAt: Date;
  durationMinutes: number;
  /** Detalle del turno en la web, o `null` si no hay `WEB_ORIGIN` válido. */
  url: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export const CALENDAR_FILENAME = 'turno.ics';
export const CALENDAR_CONTENT_TYPE = 'text/calendar; charset=utf-8';

const title = (event: CalendarEvent) =>
  `Consulta con ${event.counterpart} — MediConnect`;

const description = (event: CalendarEvent) =>
  event.url
    ? `Detalle del turno: ${event.url}`
    : 'Videoconsulta de MediConnect';

/** `20261210T150000Z`. En UTC: cada calendario lo muestra en su zona. */
function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

const endOf = (event: CalendarEvent) =>
  new Date(event.scheduledAt.getTime() + event.durationMinutes * 60_000);

function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** Líneas de 75 octetos como máximo; la continuación empieza con un espacio. */
function fold(line: string): string {
  let result = '';
  let size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > 75) {
      result += '\r\n ';
      size = 1;
    }
    result += char;
    size += bytes;
  }
  return result;
}

export function buildIcs(event: CalendarEvent): string {
  // Crece con cada cambio del turno: así el calendario mueve el evento en vez
  // de duplicarlo, sin guardar un contador aparte.
  const sequence = Math.max(
    0,
    Math.floor((event.updatedAt.getTime() - event.createdAt.getTime()) / 1000),
  );
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//MediConnect//Turnos//ES',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    // `id@dominio` como recomienda la RFC 5545. No cambiarlo nunca: con otro UID
    // los calendarios toman el turno como un evento nuevo y lo duplican.
    `UID:${event.appointmentId}@mediconnect`,
    `SEQUENCE:${sequence}`,
    `DTSTAMP:${stamp(event.updatedAt)}`,
    `DTSTART:${stamp(event.scheduledAt)}`,
    `DTEND:${stamp(endOf(event))}`,
    `SUMMARY:${escapeText(title(event))}`,
    `DESCRIPTION:${escapeText(description(event))}`,
    ...(event.url ? [`URL:${event.url}`] : []),
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT15M',
    `DESCRIPTION:${escapeText(title(event))}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ]
    .map(fold)
    .join('\r\n');
}

export function googleCalendarUrl(event: CalendarEvent): string {
  const query = new URLSearchParams({
    action: 'TEMPLATE',
    text: title(event),
    dates: `${stamp(event.scheduledAt)}/${stamp(endOf(event))}`,
    details: description(event),
  });
  return `https://calendar.google.com/calendar/render?${query.toString()}`;
}

/** El `.ics` como adjunto de un mail (Resend pide el contenido en base64). */
export function calendarAttachment(event: CalendarEvent) {
  return {
    filename: CALENDAR_FILENAME,
    content: Buffer.from(buildIcs(event), 'utf8').toString('base64'),
    contentType: CALENDAR_CONTENT_TYPE,
  };
}
