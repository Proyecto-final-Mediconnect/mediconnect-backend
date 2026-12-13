import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import {
  CARD_TOKEN_LENGTH,
  CODE_ALPHABET,
  CODE_LENGTH,
} from '../medipass.config';

/** El código tal como tiene que llegar: `CODE_LENGTH` caracteres del alfabeto. */
// Armada con constantes del código, no con input de nadie (ENG-166).
// eslint-disable-next-line security/detect-non-literal-regexp
export const CODIGO_PATTERN = new RegExp(
  `^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`,
);

/** Token de la tarjeta de emergencia (ENG-176): base64url de `CARD_TOKEN_LENGTH`. */
// Armada con constantes del código, no con input de nadie (ENG-166).
// eslint-disable-next-line security/detect-non-literal-regexp
export const TARJETA_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{${CARD_TOKEN_LENGTH}}$`,
);

/**
 * Formato de matrícula **sin separadores**: sigla opcional de hasta 6 letras
 * ("MN", "MP") y de 3 a 8 dígitos, no todos cero. No se consulta ningún
 * registro: solo descarta lo que no puede ser una matrícula.
 */
export const MATRICULA_PATTERN = /^[A-Za-z]{0,6}(?!0+$)\d{3,8}$/;

/**
 * Si el texto puede ser una matrícula. Antes de validar saca puntos, espacios y
 * guiones, que cada jurisdicción escribe distinto: "MN 123.456", "M. P. 4567" y
 * "MP-33871" valen. Lo que se guarda es el texto tal como lo escribieron.
 */
export function esMatriculaValida(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    MATRICULA_PATTERN.test(value.replace(/[.\s-]/g, ''))
  );
}

/** Saca espacios y guiones: el código se dicta y se escribe "BCD2-3FGH". */
function normalizarCodigo(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(/[\s-]/g, '').toUpperCase();
}

/** Recorta un string de texto libre; deja pasar el resto para que lo rechace el validador. */
function recortar(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

/** Como `recortar`, pero un texto vacío cuenta como no enviado. */
function recortarOpcional(value: unknown): unknown {
  const recortado = recortar(value);
  return recortado === '' ? undefined : recortado;
}

/**
 * La credencial del paciente: el código o la tarjeta. Es todo lo que manda un
 * profesional con cuenta validada (ENG-139).
 */
export class OpenVerifiedSessionDto {
  /**
   * El código rotativo que muestra la pantalla del paciente. Obligatorio salvo
   * que venga `tarjeta`: se entra por uno de los dos, nunca por ambos (eso lo
   * rechaza `MediPassService.openSession` con 400).
   */
  @ValidateIf((o: OpenVerifiedSessionDto) => o.tarjeta === undefined)
  @Transform(({ value }) => normalizarCodigo(value))
  @IsString({ message: 'El código es obligatorio' })
  @Length(CODE_LENGTH, CODE_LENGTH, {
    message: `El código tiene ${CODE_LENGTH} caracteres`,
  })
  @Matches(CODIGO_PATTERN, {
    message: 'El código tiene caracteres que no corresponden',
  })
  codigo?: string;

  /**
   * El token de la tarjeta de emergencia (ENG-176), el QR fijo que el paciente
   * lleva impreso. Llega en el fragmento de la URL (`#tarjeta=...`), que el
   * navegador no manda a ningún servidor ni deja en ningún log, y la web lo pasa
   * acá. No se normaliza: es base64url y distingue mayúsculas.
   *
   * Un token mal formado es un 400 por el mismo motivo que el código: es algo
   * que quien consulta puede revisar. Uno bien formado que no existe o se
   * desactivó es el mismo 404 genérico.
   */
  @ValidateIf((o: OpenVerifiedSessionDto) => o.tarjeta !== undefined)
  @IsString({ message: 'La tarjeta no es válida' })
  @Matches(TARJETA_PATTERN, { message: 'La tarjeta no es válida' })
  tarjeta?: string;
}

/**
 * Abre un acceso de emergencia con el código del MediPass (HU-34, ENG-73).
 *
 * Es el cuerpo del **único endpoint público** del MediPass: lo manda un médico
 * de guardia que escaneó el QR y no tiene cuenta en la plataforma. Así que todo
 * lo que llega acá es de un desconocido y se valida como tal.
 *
 * La normalización se repite acá aunque la web ya la haga (`openEmergencySession`
 * en `medipassApi.ts` saca espacios y pasa a mayúsculas): el endpoint es público
 * y también lo va a llamar la app mobile, así que no se puede confiar en que el
 * cliente lo haya hecho.
 *
 * **La diferencia entre un 400 y un 404 acá es intencional y la web depende de
 * ella.** Un 400 es un problema de los datos de quien consulta —el nombre vacío,
 * la matrícula demasiado larga, el código mal formado— y la pantalla muestra el
 * mensaje tal cual, porque es algo que esa persona puede corregir. Cualquier otro
 * rechazo (el código no existe, venció, se revocó) sale como 404 con un mensaje
 * único, para no revelar qué códigos existieron. Si un código mal formado
 * contestara "código inválido", el médico le pediría otro código al paciente en
 * vez de corregir el tipeo.
 */
export class OpenEmergencySessionDto extends OpenVerifiedSessionDto {
  /**
   * Quién está mirando. **Obligatorio**: el historial de accesos (HU-38,
   * ENG-76) existe para que el paciente vea quién abrió su ficha, y una fila sin
   * nombre no le sirve de nada. Es declarado y no verificado, y así se muestra.
   */
  @Transform(({ value }) => recortar(value))
  @IsString({ message: 'El nombre es obligatorio' })
  @MinLength(2, { message: 'El nombre es obligatorio' })
  @MaxLength(120, { message: 'El nombre es demasiado largo' })
  nombre!: string;

  /**
   * Matrícula profesional (ENG-139): se guarda como la declara quien consulta y
   * se muestra como declarada, no verificada. El profesional con cuenta
   * validada entra por `POST /medipass/sessions/profesional`.
   *
   * **Opcional durante la transición.** La web nueva (web#170) la exige, pero la
   * anterior no la manda cuando está vacía: si este backend sale primero, el
   * acceso de emergencia no puede dar 400. Sin matrícula queda como no
   * declarada (`null`). Cuando web#170 y mobile la exijan, se puede volver
   * obligatoria sacando `@IsOptional`. Si viene, tiene que tener formato.
   */
  @IsOptional()
  @Transform(({ value }) => recortarOpcional(value))
  @IsString({ message: 'La matrícula no es válida. Ejemplo: MN 123456' })
  @MaxLength(30, { message: 'La matrícula es demasiado larga' })
  @ValidateBy({
    name: 'esMatricula',
    validator: {
      validate: esMatriculaValida,
      defaultMessage: () => 'La matrícula no es válida. Ejemplo: MN 123456',
    },
  })
  matricula?: string;
}
