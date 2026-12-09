import { Transform } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { LEGAL_NOT_ACCEPTED_MESSAGE, LEGAL_VERSION } from '../../legal/legal';
import {
  LICENSE_JURISDICTION_CODES,
  type LicenseJurisdiction,
} from '../../professionals/license-jurisdiction';
import { Match } from '../decorators/match.decorator';

/** Deja solo dígitos: acepta "12.345.678" y lo guarda "12345678", como el DNI
 *  del paciente. */
const digitsOnly = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.replace(/\D/g, '') : value;

export class RegisterProfessionalDto {
  @IsEmail({}, { message: 'El email no tiene un formato válido' })
  email!: string;

  @IsString()
  @MinLength(8, { message: 'La contraseña debe tener al menos 8 caracteres' })
  @Matches(/[A-Z]/, {
    message: 'La contraseña debe incluir al menos una mayúscula',
  })
  @Matches(/[0-9]/, {
    message: 'La contraseña debe incluir al menos un número',
  })
  password!: string;

  @IsString()
  @Match('password', { message: 'Las contraseñas no coinciden' })
  passwordConfirmation!: string;

  @IsString()
  @Length(2, 60, { message: 'El nombre debe tener entre 2 y 60 caracteres' })
  firstName!: string;

  @IsString()
  @Length(2, 60, { message: 'El apellido debe tener entre 2 y 60 caracteres' })
  lastName!: string;

  /**
   * La especialidad sale del catálogo curado (`GET /specialties`) y queda
   * vinculada al crear la cuenta (ENG-252). Antes era texto libre que solo se
   * guardaba en el metadata de Supabase y se perdía.
   */
  @IsOptional()
  @IsUUID('all', { message: 'Elegí una especialidad del listado' })
  specialtyId?: string;

  /**
   * Texto libre de la web anterior a ENG-252. Se acepta para no romper el
   * registro mientras conviven las dos versiones: es obligatorio solo si no
   * viene `specialtyId`, y si coincide con el catálogo también se vincula.
   */
  @ValidateIf((dto: RegisterProfessionalDto) => !dto.specialtyId)
  @IsString({ message: 'Elegí una especialidad del listado' })
  @Length(2, 80, {
    message: 'La especialidad debe tener entre 2 y 80 caracteres',
  })
  specialty?: string;

  @IsString()
  @Matches(/^[A-Za-z0-9./-]{3,20}$/, {
    message: 'El número de matrícula no tiene un formato válido',
  })
  licenseNumber!: string;

  /**
   * DNI y jurisdicción de la matrícula (ENG-243, ADR-021). Sin los dos no se
   * puede verificar la matrícula en el REFEPS: el mismo número existe en varias
   * provincias. Se piden con las mismas reglas que el DNI del paciente.
   */
  @Transform(digitsOnly)
  @IsString({
    message: 'El DNI debe tener 7 u 8 dígitos (sin puntos ni letras)',
  })
  @Matches(/^\d{7,8}$/, {
    message: 'El DNI debe tener 7 u 8 dígitos (sin puntos ni letras)',
  })
  dni!: string;

  @IsIn(LICENSE_JURISDICTION_CODES, {
    message: 'Elegí la jurisdicción que otorgó tu matrícula',
  })
  licenseJurisdiction!: LicenseJurisdiction;

  /**
   * Versión de los textos legales que aceptó al registrarse (ENG-140). Tiene que
   * ser la vigente: es la prueba del consentimiento para tratar datos de salud
   * (Ley 25.326, art. 7), y se valida acá además del checkbox de la web.
   *
   * Esto cubre el registro **por esta API**, no es la garantía de que nadie se
   * registre sin aceptar: un `signUp` directo contra Supabase Auth con la anon
   * key no pasa por acá y el trigger `on_auth_user_created` crea el perfil
   * igual. Lo que lo cierra es `LegalAcceptedGuard`: sin aceptación vigente,
   * ninguna ruta autenticada (salvo `GET /me` y `POST /me/legal-acceptance`)
   * responde otra cosa que 403.
   *
   * **Opcional en el DTO, obligatorio cuando corresponde**, por el mismo motivo
   * que en `RegisterPatientDto`: una versión distinta de la vigente se rechaza
   * siempre, y que pueda faltar es lo que permite desplegar este backend antes
   * que la web. Con `LEGAL_ENFORCEMENT=true`, `AuthService` exige que esté.
   */
  @IsOptional()
  @Equals(LEGAL_VERSION, { message: LEGAL_NOT_ACCEPTED_MESSAGE })
  acceptedLegalVersion?: string;
}
