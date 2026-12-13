import { AR_TIMEZONE, toLocalDateTime } from '../common/time/argentina-time';
import {
  noticeDataFromPayload,
  patientNoticeText,
  PATIENT_NOTICE_TYPES,
  type PatientNoticeType,
} from './patient-notices';

/** Por qué la cuenta de MercadoPago del profesional dejó de servir (ENG-257). */
export type PaymentAccountProblem = 'REVOCADA' | 'ERROR';

/** El aviso de ENG-257: dice lo mismo en la campanita y en el mail. */
export function paymentAccountNoticeText(
  status: PaymentAccountProblem,
): InAppNotificationText {
  return status === 'REVOCADA'
    ? {
        title: 'Tu cuenta de MercadoPago se desvinculó',
        body: 'Tu cuenta de MercadoPago se desvinculó de MediConnect. Volvé a vincularla en "Mis cobros" para seguir recibiendo reservas.',
      }
    : {
        title: 'Revisá tu cuenta de MercadoPago',
        body: 'No pudimos renovar el acceso a tu cuenta de MercadoPago. Si sigue así, volvé a vincularla en "Mis cobros".',
      };
}

/**
 * El aviso de ENG-259 al administrador: la cuenta de MercadoPago de un
 * profesional quedó revocada o con error. Solo `REVOCADA` lo saca del
 * catálogo: con `ERROR` sigue publicado.
 */
export function adminPaymentAccountNoticeText(
  status: PaymentAccountProblem,
  professional?: string,
): InAppNotificationText {
  const quien = professional ?? 'un profesional';
  return status === 'REVOCADA'
    ? {
        title: `La cuenta de MercadoPago de ${quien} se desvinculó`,
        body: 'Con el split activo no puede cobrar y sale del catálogo hasta que la vuelva a vincular. Los reembolsos de sus turnos se hacen a mano.',
      }
    : {
        title: `La cuenta de MercadoPago de ${quien} tiene un error`,
        body: 'No pudimos renovar el acceso a su cuenta varias veces seguidas. Por ahora sigue en el catálogo; si no se resuelve, va a tener que volver a vincularla.',
      };
}

/** Cuántos nombres lista el resumen al administrador antes de "y N más". */
const ADMIN_SUMMARY_MAX_NAMES = 3;

/**
 * ENG-259: el resumen al administrador cuando en la misma corrida fallaron
 * varias cuentas (un solo aviso, no uno por cuenta).
 */
export function adminPaymentAccountSummaryText(
  accounts: readonly { status: PaymentAccountProblem; professional?: string }[],
): InAppNotificationText {
  const names = accounts.map((a) => a.professional ?? 'un profesional');
  const shown = names.slice(0, ADMIN_SUMMARY_MAX_NAMES).join(', ');
  const rest = names.length - ADMIN_SUMMARY_MAX_NAMES;
  const revoked = accounts.filter((a) => a.status === 'REVOCADA').length;
  const failed = accounts.length - revoked;
  const parts = [
    `${shown}${rest > 0 ? ` y ${rest} más` : ''}.`,
    revoked > 0
      ? `${revoked === 1 ? '1 se desvinculó' : `${revoked} se desvincularon`}: con el split activo no cobran y salen del catálogo hasta que las vuelvan a vincular; los reembolsos de sus turnos se hacen a mano.`
      : '',
    failed > 0
      ? failed === 1
        ? '1 tiene un error al renovar el acceso: por ahora sigue en el catálogo.'
        : `${failed} tienen un error al renovar el acceso: por ahora siguen en el catálogo.`
      : '',
  ];
  return {
    title: `${accounts.length} cuentas de MercadoPago de profesionales dejaron de funcionar`,
    body: parts.filter(Boolean).join(' '),
  };
}

/** Lo que se le muestra al usuario de un aviso in-app. */
export interface InAppNotificationText {
  title: string;
  body: string;
}

const SHORT_DATE = new Intl.DateTimeFormat('es-AR', {
  timeZone: AR_TIMEZONE,
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

/** `15 de enero`, en hora de Argentina. */
const DAY_MONTH = new Intl.DateTimeFormat('es-AR', {
  timeZone: AR_TIMEZONE,
  day: 'numeric',
  month: 'long',
});

/**
 * Arma el texto de un aviso in-app a partir de su tipo y su `payload` (ENG-69).
 *
 * El texto se arma en el servidor y no en cada cliente: así la web y la app
 * dicen lo mismo, y el formato de la fecha (hora de Argentina) se decide en un
 * solo lugar.
 *
 * El `payload` es JSON libre y lo escriben varios lados (este módulo, el seed
 * de demo). Cada campo se lee como opcional: si falta, el aviso sale igual con
 * un texto más genérico en vez de mostrar "undefined".
 */
export function renderInAppNotification(
  type: string,
  payload: unknown,
): InAppNotificationText {
  // ENG-204/208: los avisos al paciente dicen lo mismo en la campanita, el push
  // y el mail (`patient-notices.ts`).
  if ((PATIENT_NOTICE_TYPES as readonly string[]).includes(type)) {
    return patientNoticeText(
      type as PatientNoticeType,
      noticeDataFromPayload(payload),
    );
  }

  const p = asRecord(payload);
  const patient = text(p.patient);
  const professional = text(p.professional);
  const when = formatWhen(text(p.scheduledAt));

  switch (type) {
    case 'PAGO_CONFIRMADO': {
      // ENG-208: el aviso de turno asignado dice quién, cuándo, qué tipo de
      // consulta y que ya está pago. Sin el paciente, el texto viejo.
      const minutes =
        typeof p.durationMinutes === 'number' && p.durationMinutes > 0
          ? ` de ${p.durationMinutes} minutos`
          : '';
      return patient
        ? {
            title: `Turno nuevo con ${patient}`,
            body: `Reservó y pagó una videoconsulta${minutes}${when ? ` para el ${when}` : ''}. El pago ya está acreditado.`,
          }
        : {
            title: 'Pago confirmado',
            body: 'Se acreditó el pago y tu turno quedó confirmado.',
          };
    }
    case 'PAGO_ACREDITADO': {
      // ENG-199: el aviso al paciente. El monto es opcional por si falta el pago.
      const amount = formatAmount(p.amount, text(p.currency));
      return {
        title: 'Pago acreditado',
        body: `Se acreditó tu pago${amount ? ` de ${amount}` : ''}. Tu turno${professional ? ` con ${professional}` : ''}${when ? ` del ${when}` : ''} está confirmado.`,
      };
    }
    case 'TURNO_CANCELADO':
      return {
        title: 'Turno cancelado',
        body: `${patient ?? 'Un paciente'} canceló su turno${when ? ` del ${when}` : ''}. El horario quedó libre.`,
      };
    case 'TURNO_REPROGRAMADO': {
      const before = formatWhen(text(p.previousScheduledAt));
      return {
        title: 'Turno reprogramado',
        body: `${patient ?? 'Un paciente'} movió su turno${before ? ` del ${before}` : ''}${when ? ` al ${when}` : ''}.`,
      };
    }
    case 'TURNO_NO_REALIZADO': {
      // ENG-237 (casos 3 y 4): el profesional no entró a la sala.
      const quien = patient ?? 'el paciente';
      return {
        title: 'No te conectaste a una consulta',
        body: `No entraste a la consulta con ${quien}${when ? ` del ${when}` : ''}. El turno quedó a reprogramar: ${quien} puede elegir otro horario sin volver a pagar o pedir el reembolso del 100 %. Queda registrado en tu actividad.`,
      };
    }
    case 'TURNO_REEMBOLSADO': {
      // ENG-208: al profesional, cómo terminó un turno que canceló.
      const quien = patient ?? 'El paciente';
      const del = when ? ` del ${when}` : '';
      return p.cause === 'VENCIDO'
        ? {
            title: 'Se reembolsó un turno que cancelaste',
            body: `${quien} no eligió un horario nuevo a tiempo para el turno${del}, así que se le devolvió el 100 %. El turno quedó cancelado.`,
          }
        : {
            title: `${quien} pidió el reembolso`,
            body: `${quien} eligió el reembolso del 100 % del turno${del} que cancelaste, en vez de reprogramarlo. El turno quedó cancelado.`,
          };
    }
    case 'CUENTA_MERCADOPAGO':
      return paymentAccountNoticeText(
        p.status === 'REVOCADA' ? 'REVOCADA' : 'ERROR',
      );
    case 'REEMBOLSO_MANUAL': {
      // ENG-256: al administrador.
      const amount = formatAmount(p.amount, text(p.currency));
      const quien = patient ?? 'el paciente';
      const turno = [
        professional ? `con ${professional}` : undefined,
        when ? `del ${when}` : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      const motivo = text(p.motivo);
      return {
        title: 'Reembolso para devolver a mano',
        body: `Hay que devolverle ${amount ?? 'el reembolso'} a ${quien}${turno ? ` (turno ${turno})` : ''}.${motivo ? ` ${motivo}` : ''}`,
      };
    }
    case 'CONTRACARGO': {
      // ENG-260: al profesional. El monto llega como texto (datos del turno).
      const amount = formatAmount(
        typeof p.amount === 'string' ? Number(p.amount) : p.amount,
        text(p.currency),
      );
      const lead = `${patient ?? 'Un paciente'} desconoció ante su banco el pago${amount ? ` de ${amount}` : ''} del turno${when ? ` del ${when}` : ''}.`;
      // En CENTRALIZADO el cobro entró en la cuenta de la plataforma: no hay
      // nada que MercadoPago le retenga al profesional.
      return {
        title: 'Un paciente desconoció un pago',
        body:
          p.model === 'CENTRALIZADO'
            ? `${lead} Como el cobro entró en la cuenta de MediConnect, MercadoPago no toca tu cuenta. En "Mis cobros" ese turno figura como contracargo.`
            : `${lead} MercadoPago retiene ese monto de tu cuenta mientras se resuelve.`,
      };
    }
    case 'CONTRACARGO_ADMIN': {
      // ENG-260: al administrador.
      const amount = formatAmount(p.amount, text(p.currency));
      const turno = [
        professional ? `con ${professional}` : undefined,
        when ? `del ${when}` : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      // Los reembolsos que seguían abiertos se cerraron al registrar el
      // contracargo: el banco ya le devuelve la plata al paciente.
      const open = typeof p.openRefunds === 'number' ? p.openRefunds : 0;
      const openAmount = formatAmount(p.openRefundsAmount, text(p.currency));
      const reembolsos =
        open > 0
          ? ` Tenía ${open === 1 ? 'un reembolso abierto' : `${open} reembolsos abiertos`}${openAmount ? ` (${openAmount})` : ''}: ${open === 1 ? 'se cerró' : 'se cerraron'} y no hay que devolverlo a mano.${p.refundInMercadoPago === true ? ' Uno ya estaba pedido en MercadoPago: revisá que no se acredite.' : ''}`
          : '';
      // ENG-261: si ya se le había devuelto a mano, cobró dos veces.
      const returned =
        typeof p.returnedManually === 'number' ? p.returnedManually : 0;
      const returnedAmount = formatAmount(
        p.returnedManuallyAmount,
        text(p.currency),
      );
      const devueltos =
        returned > 0
          ? ` Ojo: ya le habíamos devuelto${returnedAmount ? ` ${returnedAmount}` : ''} a mano, así que cobró dos veces. Reclamale esa devolución al paciente; al profesional no se le cobra.`
          : '';
      return {
        title: 'Contracargo de un pago',
        body: `${patient ?? 'Un paciente'} desconoció ante su banco el pago${amount ? ` de ${amount}` : ''}${turno ? ` (turno ${turno})` : ''}. El pago quedó como contracargo.${reembolsos}${devueltos}`,
      };
    }
    case 'CUENTA_MERCADOPAGO_ADMIN': {
      // ENG-259: al administrador. Varias cuentas en la misma corrida: resumen.
      const accounts = Array.isArray(p.accounts)
        ? p.accounts.map((a) => {
            const account = asRecord(a);
            return {
              status: problemOf(account.status),
              professional: text(account.professional),
            };
          })
        : [];
      if (accounts.length > 1) return adminPaymentAccountSummaryText(accounts);
      return adminPaymentAccountNoticeText(
        accounts[0]?.status ?? problemOf(p.status),
        accounts[0]?.professional ?? professional,
      );
    }
    case 'TURNO_RESERVADO':
      return { title: 'Turno reservado', body: 'Tenés un turno reservado.' };
    case 'RECORDATORIO_24H': {
      const hora = timeOf(text(p.scheduledAt));
      return {
        title: 'Tu turno es mañana',
        body: `Mañana${hora ? ` a las ${hora}` : ''} tenés videoconsulta${withWho(patient, professional)}. Si no vas a poder, cancelalo así el horario queda libre.`,
      };
    }
    case 'RECORDATORIO_1H': {
      const hora = timeOf(text(p.scheduledAt));
      return {
        title: 'Tu turno empieza en una hora',
        body: `En una hora${hora ? `, a las ${hora},` : ''} tenés videoconsulta${withWho(patient, professional)}. Podés entrar unos minutos antes.`,
      };
    }
    case 'NUEVO_MENSAJE': {
      const from = text(p.from);
      // Un mensaje solo-archivo no tiene texto que mostrar (ENG-102).
      if (p.adjunto === true) {
        return {
          title: 'Mensaje nuevo',
          body: from ? `${from}: 📎 Archivo adjunto` : '📎 Archivo adjunto',
        };
      }
      return {
        title: 'Mensaje nuevo',
        body: from ? `${from} te escribió.` : 'Tenés un mensaje sin leer.',
      };
    }
    case 'MEDIPASS_ACCESO': {
      const quien = text(p.consultante);
      const matricula = text(p.matricula);
      // ENG-176: si entró con la tarjeta impresa, se dice. Es la que el paciente
      // tiene que regenerar si no reconoce el acceso, no el código.
      const con =
        p.origen === 'TARJETA' ? 'tu tarjeta de emergencia' : 'tu código';
      // Sin cuenta, nombre y matrícula los escribe quien canjea: se muestran
      // como un dicho, no como un hecho. Con cuenta validada salen de la base.
      const sujeto = !quien
        ? 'Alguien'
        : p.verificada === true
          ? quien
          : `Alguien que dijo ser ${quien}`;
      const dato = matricula
        ? ` (matrícula ${matricula}${p.verificada === true ? ', verificada' : ''})`
        : '';
      return {
        title: 'Abrieron tu MediPass',
        body: `${sujeto}${dato} abrió tu MediPass con ${con}. Si no lo reconocés, cortale el acceso.`,
      };
    }
    case 'RESENA_MODERADA': {
      // ENG-81: el aviso dice qué se decidió y, si se rechazó, por qué. Ya no
      // se generan (no hay moderación), pero quedan los viejos en la bandeja.
      const sobre = professional ? ` sobre ${professional}` : '';
      if (p.decision === 'APROBADA') {
        return {
          title: 'Publicamos tu reseña',
          body: `Tu reseña${sobre} ya se ve en su perfil.`,
        };
      }
      if (p.decision === 'RECHAZADA') {
        const motivo = text(p.reason);
        return {
          title: 'No publicamos tu reseña',
          body: `Tu reseña${sobre} no se publicó${motivo ? `: ${motivo}` : '.'}`,
        };
      }
      return {
        title: 'Tu reseña fue revisada',
        body: `Revisamos tu reseña${sobre}.`,
      };
    }
    case 'ACTIVACION_COBRO_SPLIT': {
      // ENG-255 (ADR-019 §9): el mismo texto sale por mail.
      const startsAt = formatDayMonth(text(p.startsAt));
      return {
        title: 'Vinculá tu cuenta de MercadoPago',
        body: `${startsAt ? `Desde el ${startsAt}` : 'Pronto'} los pagos de los turnos van directo a la cuenta de MercadoPago de cada profesional, y vas a necesitar la tuya vinculada para recibir reservas. Si no la vinculás, tu perfil deja de aparecer en el catálogo. La vinculás desde Mis cobros.`,
      };
    }
    case 'RESUMEN_IA_LISTO':
      // ENG-214: el borrador no está en la HC hasta que el profesional lo acepta.
      return {
        title: 'Resumen listo para revisar',
        body: `El resumen de la consulta${patient ? ` con ${patient}` : ''}${when ? ` del ${when}` : ''} está listo. Revisalo antes de guardarlo en la historia clínica.`,
      };
    default:
      return { title: 'Aviso', body: 'Tenés un aviso nuevo.' };
  }
}

function withWho(patient?: string, professional?: string): string {
  if (professional) return ` con ${professional}`;
  if (patient) return ` con ${patient}`;
  return '';
}

/** `el lunes 3 de noviembre a las 10:30` en hora de Argentina, o nada. */
function formatWhen(iso?: string): string | undefined {
  if (!iso) return undefined;
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return undefined;
  return `${SHORT_DATE.format(instant)} a las ${toLocalDateTime(instant).startTime}`;
}

/** `15 de enero` en hora de Argentina, o nada. */
function formatDayMonth(iso?: string): string | undefined {
  if (!iso) return undefined;
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return undefined;
  return DAY_MONTH.format(instant);
}

/** `$ 9.500` en pesos; otra moneda va con su código. Nada si no es un número. */
function formatAmount(value: unknown, currency = 'ARS'): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const number = new Intl.NumberFormat('es-AR', {
    maximumFractionDigits: 2,
  }).format(value);
  return currency === 'ARS' ? `$ ${number}` : `${currency} ${number}`;
}

/** `10:30` en hora de Argentina, o nada. */
function timeOf(iso?: string): string | undefined {
  if (!iso) return undefined;
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return undefined;
  return toLocalDateTime(instant).startTime;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function problemOf(value: unknown): PaymentAccountProblem {
  return value === 'REVOCADA' ? 'REVOCADA' : 'ERROR';
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : undefined;
}
