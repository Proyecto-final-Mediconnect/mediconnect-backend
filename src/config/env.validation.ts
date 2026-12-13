import { plainToInstance, Transform } from 'class-transformer';
import {
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MinLength,
  ValidateIf,
  validateSync,
} from 'class-validator';

/**
 * Trata el string vacío como "no definida".
 *
 * `@IsOptional()` solo saltea `null` y `undefined`. Una variable declarada y
 * vacía —que es exactamente como las deja `.env.example`— llega como `''`, no
 * la saltea, y rompe la validación y con ella el arranque. Lo encontró la
 * review de ENG-101 con `JOBS_SECRET=""`; `MERCADOPAGO_SANDBOX=""` tenía el
 * mismo problema y `.env.example` lo trae así, así que copiar el ejemplo a
 * `.env` dejaba el backend sin arrancar.
 *
 * Va antes de `@IsOptional()` en cada variable opcional cuyo valor vacío tenga
 * que significar "ausente".
 */
const EmptyAsUndefined = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) =>
    value === '' ? undefined : value,
  );

/**
 * En producción algunas variables dejan de ser opcionales (ENG-230): un valor
 * por default que en local es cómodo —la web en `localhost`, la barrera legal
 * apagada, el modo de MercadoPago deducido del token— en producción es una falla
 * silenciosa. Ahí se exige que estén declaradas, y el arranque falla diciendo
 * cuál falta.
 */
const isProduction = (env: EnvironmentVariables): boolean =>
  env.NODE_ENV === 'production';

class EnvironmentVariables {
  @IsString()
  DATABASE_URL!: string;

  // Origen del JWKS usado para verificar JWTs de Supabase (ver ENG-40/ENG-92).
  // `require_tld: false` porque en desarrollo local puede apuntar a una
  // instancia self-hosted (ej. http://localhost:54321).
  @IsUrl({ require_tld: false, require_protocol: true })
  SUPABASE_URL!: string;

  @IsString()
  SUPABASE_ANON_KEY!: string;

  // La usa solo la subida de documentos clínicos (ENG-164), que no tiene política
  // de INSERT en Storage. Opcional para no romper CI/local: sin ella, subir da 500.
  @IsOptional()
  @IsString()
  SUPABASE_SERVICE_ROLE_KEY?: string;

  @IsOptional()
  @IsIn(['development', 'test', 'production'])
  NODE_ENV?: string;

  // URL de la web (ENG-230). La usan CORS, los links de los mails (recuperar la
  // contraseña, confirmar el email, avisos de turnos) y la vuelta del checkout de
  // MercadoPago. Obligatoria en producción: sin ella todo eso apuntaba a
  // `localhost:5173` sin ningún error. Fuera de producción, si falta, se usa
  // `localhost:5173` (ver `config/web-origin.ts`). Una sola URL, sin lista.
  @EmptyAsUndefined()
  @ValidateIf(
    (env: EnvironmentVariables) =>
      isProduction(env) || env.WEB_ORIGIN !== undefined,
  )
  @IsUrl(
    { require_tld: false, require_protocol: true },
    {
      message:
        'WEB_ORIGIN tiene que ser la URL de la web (una sola, con https://). Es obligatoria en producción.',
    },
  )
  WEB_ORIGIN?: string;

  // Monitoreo de errores (ENG-83). Opcional a propósito: sin DSN el SDK queda
  // inactivo, y así local y CI corren sin configuración extra ni eventos de
  // desarrollo ensuciando el dashboard. Se valida como URL para que un DSN mal
  // pegado falle al bootear en vez de dejar de reportar en silencio.
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  SENTRY_DSN?: string;

  // Separa producción de staging en el dashboard. Si falta, `instrument.ts` cae
  // a NODE_ENV.
  @IsOptional()
  @IsString()
  SENTRY_ENVIRONMENT?: string;

  // Versión desplegada (ej. el SHA del commit), para distinguir errores nuevos
  // de los que ya venían.
  @IsOptional()
  @IsString()
  SENTRY_RELEASE?: string;

  // Daily.co (ENG-51). Opcional por el mismo motivo que SENTRY_DSN: sin ella el
  // backend tiene que bootear igual en CI y en local, donde no hay credenciales
  // de terceros. Los endpoints de video contestan 503 explicando que falta, en
  // vez de tumbar toda la app por una feature que la mayoría de los tickets no
  // toca.
  @IsOptional()
  @IsString()
  DAILY_API_KEY?: string;

  // Solo para apuntar a un mock de la API de Daily en pruebas manuales. Si no se
  // declara, `DailyService` usa el endpoint real (`DAILY_API_URL` de daily.config).
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  DAILY_API_URL?: string;

  // Grabación del audio de la consulta (ENG-125, ADR-020). Solo `true` la
  // prende, y además necesita DATA_ENCRYPTION_KEYS.
  @IsOptional()
  @IsIn(['true', 'false'])
  CONSULTATION_RECORDING_ENABLED?: string;

  // Borrador de HC a partir de un estudio en PDF, con IA. Apagado por defecto:
  // solo `true` lo prende, y además necesita DATA_ENCRYPTION_KEYS.
  @IsOptional()
  @IsIn(['true', 'false'])
  AI_STUDY_DRAFTS_ENABLED?: string;

  // MercadoPago (ENG-61/ENG-64, ADR-013). Opcional por el mismo motivo que
  // DAILY_API_KEY: CI y local tienen que bootear sin credenciales de terceros, y
  // los endpoints de pago contestan 503 explicando que falta.
  //
  // El prefijo separa los dos entornos y es lo ÚNICO que los separa: sandbox y
  // producción comparten el host `api.mercadopago.com`. `TEST-` cobra de
  // mentira, `APP_USR-` cobra de verdad. Se valida el formato acá para que un
  // token productivo pegado por error en un `.env` de desarrollo se note al
  // bootear y no cuando alguien ya cobró.
  @IsOptional()
  @Matches(/^(TEST|APP_USR)-/, {
    message:
      'MERCADOPAGO_ACCESS_TOKEN debe empezar con TEST- (sandbox) o APP_USR- (producción).',
  })
  MERCADOPAGO_ACCESS_TOKEN?: string;

  // Clave secreta del webhook, del panel de MercadoPago. Es lo que firma el
  // manifest de las notificaciones: sin ella el endpoint público de ENG-64 no
  // puede distinguir a MercadoPago de cualquiera, y por eso rechaza todo cuando
  // falta en vez de procesar sin verificar.
  @IsOptional()
  @IsString()
  MERCADOPAGO_WEBHOOK_SECRET?: string;

  // Secreto compartido con el workflow que dispara los jobs (`/internal/jobs/*`,
  // ENG-101). Opcional: sin él los jobs contestan 503 en vez de quedar abiertos.
  // Largo mínimo para que no se pueda adivinar. El string vacío cuenta como sin
  // definir: `@IsOptional` no lo saltea y el backend no arrancaría.
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  @MinLength(32)
  JOBS_SECRET?: string;

  // Emails de turno con Resend (ENG-68). Opcionales: sin alguno de los dos los
  // emails quedan apagados y el resto del backend funciona igual.
  @IsOptional()
  @IsString()
  RESEND_API_KEY?: string;

  // Remitente, p. ej. `MediConnect <turnos@mediconnect.ar>`. El dominio tiene
  // que estar verificado en Resend; sin dominio propio sirve
  // `onboarding@resend.dev`, que solo entrega a la casilla dueña de la cuenta.
  @IsOptional()
  @IsString()
  EMAIL_FROM?: string;

  // Solo para apuntar a un mock de la API en pruebas manuales, igual que
  // DAILY_API_URL. Sin esto se usa https://api.resend.com.
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  RESEND_API_URL?: string;

  // Push a la app mobile por Expo (ENG-71). Opcional: solo hace falta si el
  // proyecto de Expo tiene "Enhanced Security for Push" activado.
  @IsOptional()
  @IsString()
  EXPO_ACCESS_TOKEN?: string;

  // Solo para apuntar a un mock de Expo Push en pruebas manuales. Sin esto se
  // usa https://exp.host.
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  EXPO_PUSH_URL?: string;

  // Solo para apuntar a un mock de la API en pruebas manuales, igual que
  // DAILY_API_URL. Sin esto se usa el endpoint real de mercadopago.config.
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  MERCADOPAGO_API_URL?: string;

  // URL pública a la que MercadoPago manda los webhooks. Tiene que ser HTTPS y
  // alcanzable desde afuera: en local hace falta un túnel (ver el informe de
  // ENG-61). La usa ENG-63 al crear la preferencia. Se exige `https` acá porque
  // MercadoPago no notifica a `http://`: con una URL así el pago se cobra y el
  // webhook no llega nunca, sin ningún error que lo avise.
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['https'] })
  MERCADOPAGO_NOTIFICATION_URL?: string;

  // Fuerza el entorno de MercadoPago en vez de inferirlo del prefijo del token.
  // Hace falta con credenciales de un usuario de prueba, que son `APP_USR-`
  // igual que las productivas: ahí el prefijo no distingue nada. Ver
  // `MercadoPagoService.isSandbox`.
  //
  // En producción, si hay token, es obligatoria (ENG-230): cobrar de verdad o de
  // mentira no puede depender de una inferencia.
  @EmptyAsUndefined()
  @ValidateIf(
    (env: EnvironmentVariables) =>
      env.MERCADOPAGO_SANDBOX !== undefined ||
      (isProduction(env) && env.MERCADOPAGO_ACCESS_TOKEN !== undefined),
  )
  @IsIn(['true', 'false'], {
    message:
      'MERCADOPAGO_SANDBOX tiene que ser true (sandbox) o false (cobros reales). Con MERCADOPAGO_ACCESS_TOKEN cargado, es obligatoria en producción.',
  })
  MERCADOPAGO_SANDBOX?: string;

  // Exige la aceptación de los textos legales en toda ruta autenticada y en el
  // registro (ENG-140). Opcional y apagada por default: el backend se despliega
  // antes que la web, y entre los dos deploys exigirla rompería el registro y
  // dejaría 403 a todos los usuarios existentes. Se prende cuando la web y el
  // build mobile ya están publicados — ver `docs/security/legal-enforcement.md`.
  //
  // En producción es obligatoria (ENG-230): exigir o no la aceptación de los
  // términos es una decisión, y tiene que estar escrita en Render en vez de
  // quedar apagada porque nadie cargó la variable.
  @EmptyAsUndefined()
  @ValidateIf(
    (env: EnvironmentVariables) =>
      isProduction(env) || env.LEGAL_ENFORCEMENT !== undefined,
  )
  @IsIn(['true', 'false'], {
    message:
      'LEGAL_ENFORCEMENT tiene que ser true o false. Es obligatoria en producción.',
  })
  LEGAL_ENFORCEMENT?: string;

  // ENG-209 (ADR-019): app de la plataforma en MercadoPago, para que cada
  // profesional vincule su cuenta por OAuth. Opcionales: sin las tres, la
  // vinculación contesta 503 y el resto anda igual. La Redirect URL tiene que ser
  // EXACTAMENTE la configurada en la app de MercadoPago y apuntar a
  // `/payments/mercadopago/oauth/callback` de este backend.
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  MERCADOPAGO_CLIENT_ID?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  MERCADOPAGO_CLIENT_SECRET?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['https'] })
  MERCADOPAGO_OAUTH_REDIRECT_URI?: string;

  /**
   * ENG-210: cobrar con split (token del profesional + `marketplace_fee`).
   * Apagado por default; con `true`, quien no vinculó su cuenta sale del catálogo.
   */
  @EmptyAsUndefined()
  @IsOptional()
  @IsIn(['true', 'false'])
  PAYMENTS_SPLIT_ENABLED?: 'true' | 'false';

  /**
   * ENG-210: prueba piloto. IDs de profesionales separados por coma que cobran
   * con split aunque `PAYMENTS_SPLIT_ENABLED` esté apagado. No filtra el catálogo.
   */
  @EmptyAsUndefined()
  @IsOptional()
  @Matches(/^[0-9a-f,\s-]+$/i, {
    message:
      'PAYMENTS_SPLIT_PILOT_PROFESSIONALS: IDs de profesionales separados por coma',
  })
  PAYMENTS_SPLIT_PILOT_PROFESSIONALS?: string;

  /**
   * ENG-255: fecha en que se va a prender el split (ISO 8601, p. ej.
   * `2027-01-15` o `2027-01-15T00:00:00-03:00`). Solo anuncia: la web muestra
   * el aviso y el job `notify-split-activation` les escribe a los que no
   * vincularon su cuenta. No prende nada; eso sigue siendo `PAYMENTS_SPLIT_ENABLED`.
   */
  @EmptyAsUndefined()
  @IsOptional()
  @IsISO8601(
    { strict: true },
    {
      message:
        'PAYMENTS_SPLIT_STARTS_AT debe ser una fecha ISO 8601 (p. ej. 2027-01-15).',
    },
  )
  PAYMENTS_SPLIT_STARTS_AT?: string;

  // Claves maestras del cifrado del contenido clínico (ENG-216, ADR-020):
  // `k1:<base64 de 32 bytes>`, y para rotar `k1:<...>,k2:<...>` (la última es la
  // activa). Opcional: sin ella lo nuevo se guarda sin cifrar, como antes. El
  // formato (kid, 32 bytes, sin repetidos) lo valida `parseKeyring` al crear el
  // `CryptoModule`, que no deja arrancar con una clave mal formada. Sus mensajes
  // nunca repiten el valor: es un secreto.
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  DATA_ENCRYPTION_KEYS?: string;

  // Disparo del pipeline de IA en GitHub Actions (ENG-214). Opcionales: sin
  // token no se dispara y el cron del workflow procesa la cola igual.
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  AI_PIPELINE_GITHUB_TOKEN?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @Matches(/^[\w.-]+\/[\w.-]+$/, {
    message: 'AI_PIPELINE_GITHUB_REPO debe ser <owner>/<repo>.',
  })
  AI_PIPELINE_GITHUB_REPO?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  AI_PIPELINE_WORKFLOW?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  AI_PIPELINE_REF?: string;

  // Cuenta SISA con permiso para el WS020 (ENG-244, ADR-021). Opcionales: sin
  // ellas la matrícula no se consulta en el REFEPS y la cola muestra "No se
  // pudo consultar". Son secretos: no van a logs.
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  SISA_USER?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  SISA_PASSWORD?: string;
}

/** Falla rápido al bootear si falta o está mal formada una env var requerida,
 *  en vez de dejar que cada servicio la descubra por su cuenta en runtime. */
export function validate(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });

  if (errors.length > 0) {
    const details = errors
      .map((error) => Object.values(error.constraints ?? {}).join(', '))
      .join('; ');
    throw new Error(`Configuración de entorno inválida: ${details}`);
  }

  return validated;
}
