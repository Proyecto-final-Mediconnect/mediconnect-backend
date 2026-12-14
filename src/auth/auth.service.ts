import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import type { LegalAcceptanceContext } from '../legal/acceptance-context';
import { LEGAL_NOT_ACCEPTED_MESSAGE, LEGAL_VERSION } from '../legal/legal';
import { LegalEnforcement } from '../legal/legal-enforcement';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { LicenseCheckService } from '../admin/license-registry/license-check.service';
import { RegisterPatientDto } from './dto/register-patient.dto';
import { RegisterProfessionalDto } from './dto/register-professional.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { webOrigin } from '../config/web-origin';

/** Respuesta genérica: idéntica exista o no la cuenta (no revela si el email
 *  ya está registrado — criterio de seguridad de ENG-42). */
const GENERIC_REGISTER_MESSAGE =
  'Registro iniciado. Revisá tu email para verificar tu cuenta.';

/** Respuesta genérica al pedir el enlace de recuperación (ENG-142): la misma
 *  exista o no la cuenta, para no revelar qué emails están registrados. */
const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'Si hay una cuenta con ese email, te mandamos un enlace para elegir una contraseña nueva. Revisá tu correo.';

/** Tiempo mínimo, en ms, que tarda `forgotPassword` en responder (ENG-146).
 *  Con cuenta existente GoTrue manda el mail dentro del request y tarda más
 *  que sin cuenta; completar hasta este piso, exista o no, tapa esa diferencia.
 *  Tiene que quedar por encima del caso lento (el envío del mail). 3 s es un
 *  valor conservador, elegido sin medir: confirmarlo midiendo en staging. Si
 *  Supabase tarda más que el piso, la respuesta sale cuando termina (no se
 *  corta la espera). */
export const FORGOT_PASSWORD_MIN_RESPONSE_MS = 3000;

const INVALID_RECOVERY_LINK_MESSAGE =
  'El enlace para restablecer la contraseña no es válido o ya venció. Pedí uno nuevo.';

/** `code` estable en el body de los errores que ocurren DESPUÉS de canjear el
 *  `token_hash` (ENG-142): el enlace ya se gastó, así que el front tiene que
 *  llevar al usuario a pedir uno nuevo en vez de dejarlo reintentar. */
export const RECOVERY_LINK_CONSUMED_CODE = 'RECOVERY_LINK_CONSUMED';

const NEW_LINK_HINT = 'Por seguridad, este enlace ya no sirve: pedí uno nuevo.';

/** Adónde lleva el enlace del mail de recuperación. El template de Supabase
 *  arma `{{ .RedirectTo }}?token_hash=…&type=recovery` sobre esta URL, que
 *  tiene que estar en las Redirect URLs del proyecto. */
function passwordResetRedirectUrl(): string {
  return `${webOrigin()}/restablecer-contrasena`;
}

/** "Clínica médica" y "clinica medica" son la misma especialidad (ENG-252). */
function normalizeName(texto: string): string {
  return texto.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** Adónde vuelve el link del mail de verificación del registro: al ingreso de
 *  la web. Sin esto Supabase usa la "Site URL" del proyecto, y si quedó en
 *  localhost el link verifica la cuenta pero termina en una página que no
 *  carga. Tiene que estar en las Redirect URLs del proyecto. */
function signupRedirectUrl(): string {
  return `${webOrigin()}/ingresar`;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly prisma: PrismaService,
    private readonly enforcement: LegalEnforcement,
    private readonly licenseChecks: LicenseCheckService,
  ) {}

  /**
   * Exige `acceptedLegalVersion` cuando la aplicación del consentimiento está
   * prendida (ENG-140).
   *
   * El DTO lo deja opcional para poder desplegar este backend antes que la web
   * —si lo exigiera desde el merge, el registro de la web vieja rompería con
   * 400—, así que la obligatoriedad se decide acá, con el flag. Que la versión
   * sea la vigente ya lo valida el DTO: esto solo cubre que falte.
   *
   * Se chequea **antes** del `signUp`: si saltara después, la cuenta ya estaría
   * creada en Supabase y el usuario no podría reintentar con el mismo email.
   */
  private requireLegalAcceptance(acceptedLegalVersion?: string): void {
    if (this.enforcement.isEnabled() && !acceptedLegalVersion) {
      throw new BadRequestException(LEGAL_NOT_ACCEPTED_MESSAGE);
    }
  }

  /**
   * Deja constancia de que el usuario recién creado aceptó los textos legales
   * vigentes (ENG-140). El DTO ya exigió que `acceptedLegalVersion` sea la
   * vigente, así que acá se guarda `LEGAL_VERSION` y no lo que mandó el cliente.
   *
   * El perfil ya existe: lo crea el trigger `on_auth_user_created` dentro del
   * mismo `signUp`.
   *
   * Un fallo acá **no** falla el registro: la cuenta en Supabase ya está creada,
   * y responder error haría que el usuario lo intente de nuevo contra un email
   * que ya existe. Sin la fila, `GET /me` informa que no aceptó y la web se lo
   * vuelve a pedir antes de dejarlo usar la app (y `LegalAcceptedGuard` no lo
   * deja usar la API hasta que acepte).
   *
   * Que no se haya podido guardar un consentimiento es un evento de compliance:
   * además del log va a Sentry, para notar si empieza a fallar seguido.
   */
  private async recordLegalAcceptance(
    userId: string,
    context: LegalAcceptanceContext,
  ): Promise<void> {
    try {
      await this.prisma.legalAcceptance.createMany({
        data: [
          {
            profile_id: userId,
            version: LEGAL_VERSION,
            source: 'REGISTER',
            ip: context.ip,
            user_agent: context.userAgent,
          },
        ],
        skipDuplicates: true,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo registrar la aceptación legal de ${userId}: ${String(error)}`,
      );
      Sentry.captureException(error, {
        tags: { feature: 'eng140', operation: 'record_legal_acceptance' },
      });
    }
  }

  /**
   * La especialidad del catálogo que eligió el profesional (ENG-252).
   *
   * Con `specialtyId` (la web actual) tiene que existir: si no, 400 **antes**
   * del `signUp`, igual que la aceptación legal, para no dejar una cuenta
   * creada. Con el texto de la web anterior se busca por nombre ignorando
   * mayúsculas y acentos; si no coincide con ninguna, el registro sigue como
   * antes y el profesional la elige después desde su perfil.
   */
  private async resolveSpecialty(
    dto: RegisterProfessionalDto,
  ): Promise<{ id: string; name: string } | null> {
    if (dto.specialtyId) {
      const specialty = await this.prisma.specialty.findUnique({
        where: { id: dto.specialtyId },
        select: { id: true, name: true },
      });
      if (!specialty) {
        throw new BadRequestException('Elegí una especialidad del listado');
      }
      return specialty;
    }
    if (!dto.specialty) return null;
    const buscada = normalizeName(dto.specialty);
    const catalogo = await this.prisma.specialty.findMany({
      select: { id: true, name: true },
    });
    return catalogo.find((s) => normalizeName(s.name) === buscada) ?? null;
  }

  /**
   * Vincula la especialidad al profesional recién creado. La fila de
   * `professionals` ya existe: la crea el trigger dentro del mismo `signUp`.
   *
   * Igual que la aceptación legal, un fallo acá no falla el registro: la cuenta
   * ya está creada y el profesional puede elegirla desde su perfil. Va a Sentry
   * para notar si pasa seguido.
   */
  private async linkSpecialty(
    professionalId: string,
    specialtyId: string,
  ): Promise<void> {
    try {
      await this.prisma.professionalSpecialty.createMany({
        data: [{ professional_id: professionalId, specialty_id: specialtyId }],
        skipDuplicates: true,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo vincular la especialidad de ${professionalId}: ${String(error)}`,
      );
      Sentry.captureException(error, {
        tags: { feature: 'eng252', operation: 'link_specialty' },
      });
    }
  }

  /** Traduce un error de Supabase Auth (signUp/signIn) a una excepción HTTP con
   *  mensaje amigable, sin filtrar detalles crudos como "fetch failed". */
  private throwAuthError(error: { status?: number; message: string }): never {
    // Rate limit del plan Free.
    if (error.status === 429) {
      throw new ServiceUnavailableException(
        'Demasiados intentos. Probá de nuevo en unos minutos.',
      );
    }
    // Sin `status` = fallo de red / Supabase inalcanzable (ej. error.message
    // "fetch failed"). No lo mostramos crudo: mensaje amigable y 503.
    if (!error.status) {
      throw new ServiceUnavailableException(
        'No pudimos conectar con el servicio. Probá de nuevo en unos minutos.',
      );
    }
    throw new BadRequestException(error.message);
  }

  async registerPatient(
    dto: RegisterPatientDto,
    context: LegalAcceptanceContext,
  ): Promise<{ message: string }> {
    this.requireLegalAcceptance(dto.acceptedLegalVersion);

    const { data, error } = await this.supabase.getClient().auth.signUp({
      email: dto.email,
      password: dto.password,
      options: { emailRedirectTo: signupRedirectUrl() },
    });

    if (error) {
      this.throwAuthError(error);
    }

    // Con "Confirm email" activo, si el email ya existe y está confirmado,
    // Supabase devuelve un user ofuscado con identities vacío. Respondemos el
    // mismo mensaje genérico para no revelar que la cuenta existe.
    if (data.user && data.user.identities?.length === 0) {
      this.logger.debug('Registro con email ya existente (respuesta genérica)');
      return { message: GENERIC_REGISTER_MESSAGE };
    }

    // Solo si el cliente mandó la aceptación: con el flag apagado y una web
    // vieja no viene, y guardar una fila que nadie aceptó sería inventar la
    // prueba del consentimiento.
    if (data.user && dto.acceptedLegalVersion) {
      await this.recordLegalAcceptance(data.user.id, context);
    }

    return { message: GENERIC_REGISTER_MESSAGE };
  }

  async registerProfessional(
    dto: RegisterProfessionalDto,
    context: LegalAcceptanceContext,
  ): Promise<{ message: string }> {
    this.requireLegalAcceptance(dto.acceptedLegalVersion);
    const specialty = await this.resolveSpecialty(dto);

    // Los datos profesionales viajan en raw_user_meta_data (options.data). El
    // trigger on_auth_user_created los consume para crear el perfil con
    // role=PROFESIONAL y la fila en `professionals` con estado
    // PENDIENTE_VALIDACION_MATRICULA (validación de matrícula manual en el MVP).
    const { data, error } = await this.supabase.getClient().auth.signUp({
      email: dto.email,
      password: dto.password,
      options: {
        emailRedirectTo: signupRedirectUrl(),
        data: {
          role: 'PROFESIONAL',
          first_name: dto.firstName,
          last_name: dto.lastName,
          specialty: specialty?.name ?? dto.specialty,
          license_number: dto.licenseNumber,
          dni: dto.dni,
          license_jurisdiction: dto.licenseJurisdiction,
        },
      },
    });

    if (error) {
      this.throwAuthError(error);
    }

    // Mismo criterio anti-enumeration que el registro de paciente: si el email
    // ya existe (identities vacío), respondemos idéntico sin revelarlo.
    if (data.user && data.user.identities?.length === 0) {
      this.logger.debug('Registro con email ya existente (respuesta genérica)');
      return { message: GENERIC_REGISTER_MESSAGE };
    }

    // Solo si el cliente mandó la aceptación: con el flag apagado y una web
    // vieja no viene, y guardar una fila que nadie aceptó sería inventar la
    // prueba del consentimiento.
    if (data.user && dto.acceptedLegalVersion) {
      await this.recordLegalAcceptance(data.user.id, context);
    }

    if (data.user && specialty) {
      await this.linkSpecialty(data.user.id, specialty.id);
    }

    // ENG-244: la matrícula se consulta en el REFEPS en segundo plano. No se
    // espera: si SISA tarda o falla, el registro responde igual.
    if (data.user) {
      this.licenseChecks.checkInBackground(data.user.id);
    }

    return { message: GENERIC_REGISTER_MESSAGE };
  }

  async login(dto: LoginDto) {
    const { data, error } = await this.supabase
      .getClient()
      .auth.signInWithPassword({ email: dto.email, password: dto.password });

    if (error) {
      if (error.status === 429) {
        throw new ServiceUnavailableException(
          'Demasiados intentos. Probá de nuevo en unos minutos.',
        );
      }
      // Credenciales inválidas O email sin confirmar → MISMO mensaje genérico,
      // para no revelar si la cuenta existe (anti email-enumeration). La guía
      // de "revisá tu correo" ya vive en la pantalla de registro.
      throw new UnauthorizedException('Email o contraseña incorrectos.');
    }

    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      user: { id: data.user.id, email: data.user.email },
      // ENG-88: con la verificación en dos pasos activa, esta sesión es solo el
      // primer paso (`aal1`). Los controllers no la entregan como sesión: piden
      // el código y la cambian por una `aal2`.
      mfaRequired: (data.user.factors ?? []).some(
        (f) => f.factor_type === 'totp' && f.status === 'verified',
      ),
    };
  }

  async refresh(refreshToken: string) {
    const { data, error } = await this.supabase
      .getClient()
      .auth.refreshSession({ refresh_token: refreshToken });

    if (error || !data.session || !data.user) {
      if (error?.status === 429) {
        throw new ServiceUnavailableException(
          'Demasiados intentos. Probá de nuevo en unos minutos.',
        );
      }
      // Fallo de infra (Supabase inalcanzable = sin `status`, o 5xx
      // transitorio): NO es un token inválido. Devolvemos 503 para que el
      // controller NO limpie las cookies — deslogear al usuario por una caída
      // temporal de Supabase sería un falso negativo (mismo criterio que
      // JwtAuthGuard). Solo un error real del token (400) desloguea.
      if (error && (!error.status || error.status >= 500)) {
        throw new ServiceUnavailableException(
          'No pudimos renovar tu sesión. Probá de nuevo en unos minutos.',
        );
      }
      // Refresh token inválido, vencido o ya usado (Supabase rota el refresh
      // token en cada uso: uno viejo reusado cae acá). No hay nada que
      // reintentar del lado del cliente salvo loguearse de nuevo.
      throw new UnauthorizedException(
        'Sesión inválida. Iniciá sesión de nuevo.',
      );
    }

    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      user: { id: data.user.id, email: data.user.email },
    };
  }

  /**
   * Manda el mail con el enlace para elegir una contraseña nueva (ENG-142).
   *
   * Responde siempre lo mismo, exista o no la cuenta. Supabase tampoco lo
   * revela, pero además tragamos sus errores "de negocio" —incluido el límite
   * de un mail por minuto por usuario—, porque un mensaje distinto delataría que
   * el email está registrado. Solo una caída de Supabase (sin `status`) se
   * informa: no dice nada sobre la cuenta y el usuario necesita saber que el
   * mail no salió.
   *
   * Canal lateral de tiempo (ENG-146): con cuenta existente GoTrue manda el
   * mail dentro del request y tarda más. NO se dispara sin `await`: se perdería
   * el 503 cuando Supabase no responde y el usuario esperaría un mail que
   * nunca sale, sin aviso. En cambio se espera a Supabase y, además, se
   * completa hasta `FORGOT_PASSWORD_MIN_RESPONSE_MS`, exista o no la cuenta.
   * El piso también rige para el 503: se lanza recién pasado el mínimo (el
   * error no se oculta, solo se demora), así ninguna rama es distinguible por
   * tiempo. El throttle de 3/min por IP sigue limitando la medición.
   */
  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const startedAt = Date.now();
    try {
      const { error } = await this.supabase
        .getClient()
        .auth.resetPasswordForEmail(dto.email, {
          redirectTo: passwordResetRedirectUrl(),
        });

      if (error) {
        if (!error.status) {
          throw new ServiceUnavailableException(
            'No pudimos conectar con el servicio. Probá de nuevo en unos minutos.',
          );
        }
        this.logger.warn(
          `No se pudo enviar el mail de recuperación (status ${error.status}): ${error.message}`,
        );
      }

      return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
    } finally {
      const remaining =
        FORGOT_PASSWORD_MIN_RESPONSE_MS - (Date.now() - startedAt);
      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }
    }
  }

  /**
   * Cambia la contraseña con el `token_hash` del enlace del mail (ENG-142).
   *
   * 1. `verifyOtp` canjea el token —de un solo uso— por una sesión de
   *    recuperación. Es lo que prueba que quien pide el cambio controla el email.
   * 2. Con esa sesión se cambia la contraseña.
   * 3. Se cierran **todas** las sesiones del usuario (`scope: 'global'`): si
   *    alguien más había entrado a la cuenta, pierde el refresh token. Los
   *    access tokens ya emitidos siguen valiendo hasta que vencen (1 h).
   *
   * Usa un cliente descartable: la sesión de recuperación no puede quedar en el
   * cliente compartido.
   *
   * Ojo: tras el paso 1 el enlace ya está gastado. Cualquier error del paso 2
   * avisa que hay que pedir un enlace nuevo y trae `code:
   * RECOVERY_LINK_CONSUMED` en el body para que el front lo maneje.
   */
  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const client = this.supabase.createSessionClient();

    const { data, error: verifyError } = await client.auth.verifyOtp({
      token_hash: dto.tokenHash,
      type: 'recovery',
    });

    if (verifyError || !data.session) {
      // Sin `status` (red caída), 429 o 5xx de Supabase: es un fallo de infra,
      // no un enlace inválido (mismo criterio que `refresh()`). 503 para que
      // el usuario reintente con el mismo enlace, que todavía no se gastó.
      if (
        verifyError &&
        (!verifyError.status ||
          verifyError.status === 429 ||
          verifyError.status >= 500)
      ) {
        if (verifyError.status && verifyError.status >= 500) {
          throw new ServiceUnavailableException(
            'No pudimos conectar con el servicio. Probá de nuevo en unos minutos.',
          );
        }
        this.throwAuthError(verifyError);
      }
      throw new BadRequestException(INVALID_RECOVERY_LINK_MESSAGE);
    }

    const { error: updateError } = await client.auth.updateUser({
      password: dto.password,
    });

    if (updateError) {
      // El enlace ya se consumió en `verifyOtp`: todos los errores de acá
      // llevan el `code` y el aviso de pedir un enlace nuevo.
      if (updateError.code === 'same_password') {
        throw new BadRequestException({
          message: `La contraseña nueva tiene que ser distinta de la anterior. ${NEW_LINK_HINT}`,
          code: RECOVERY_LINK_CONSUMED_CODE,
        });
      }
      // ENG-88: con la verificación en dos pasos activa, Supabase Auth exige
      // una sesión `aal2` para cambiar la contraseña, y la de recuperación es
      // `aal1`. Llevarla a `aal2` pide el código TOTP, que este endpoint no
      // recibe: sumarlo cambia el contrato con la web y la app. PENDIENTE:
      // un paso con el código en el restablecimiento. Mientras tanto, un
      // mensaje claro y la recuperación por soporte (borrar el factor desde el
      // panel de Supabase, ver docs).
      if (updateError.code === 'insufficient_aal') {
        throw new BadRequestException({
          message:
            'Tu cuenta tiene activa la verificación en dos pasos y por ahora no se puede restablecer la contraseña con el enlace del mail. Escribinos a soporte para recuperar el acceso.',
          code: RECOVERY_LINK_CONSUMED_CODE,
        });
      }
      if (updateError.code === 'weak_password') {
        throw new BadRequestException({
          message: `La contraseña es muy débil. ${NEW_LINK_HINT}`,
          code: RECOVERY_LINK_CONSUMED_CODE,
        });
      }
      if (!updateError.status || updateError.status >= 500) {
        throw new ServiceUnavailableException({
          message: `No pudimos cambiar la contraseña. ${NEW_LINK_HINT}`,
          code: RECOVERY_LINK_CONSUMED_CODE,
        });
      }
      throw new BadRequestException({
        message: `${updateError.message} ${NEW_LINK_HINT}`,
        code: RECOVERY_LINK_CONSUMED_CODE,
      });
    }

    const { error: signOutError } = await client.auth.signOut({
      scope: 'global',
    });
    if (signOutError) {
      // La contraseña ya cambió: no fallamos el pedido por esto.
      this.logger.warn(
        `No se pudieron cerrar las sesiones tras restablecer la contraseña: ${signOutError.message}`,
      );
    }

    return {
      message:
        'Listo, cambiaste tu contraseña. Ya podés ingresar con la nueva.',
    };
  }
}
