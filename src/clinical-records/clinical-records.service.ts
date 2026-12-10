import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  toVitalBlock,
  VITAL_SELECT,
  type VitalBlock,
} from '../medipass/vital-block';
import {
  JOIN_OPENS_MINUTES_BEFORE,
  joinWindowFor,
} from '../video/consultation.config';

import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import {
  ClinicalDataCipher,
  type PatientOpener,
} from '../common/crypto/clinical-data-cipher';
import {
  clinicalContentAt,
  DecryptionError,
} from '../common/crypto/data-encryption';
import {
  appendEntry,
  chainEntryFromRow,
  GENESIS_HASH,
  verifyChain,
  type ChainEntry,
  type ChainEntryRow,
  type ChainVerification,
} from '../common/hash-chain/hash-chain';
import {
  CLINICAL_ENTRY_RESOURCE_TYPE,
  toClinicalImpression,
} from './clinical-entry.fhir';
import { CorrectClinicalEntryDto } from './dto/correct-clinical-entry.dto';
import { CreateClinicalEntryDto } from './dto/create-clinical-entry.dto';

/**
 * Lo que lee `readPatientVital`: el bloque vital sin el contacto de emergencia,
 * que no se entrega y por eso tampoco se trae de la base.
 */
const VITAL_SIN_CONTACTO = (() => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { emergency_contact, ...resto } = VITAL_SELECT;
  return resto;
})();

/** Hasta cuántas horas después del final del turno el profesional todavía ve
 *  la ficha: es el tiempo para cargar la evolución (igual que el cierre manual
 *  del turno, ENG-189). */
export const VITAL_READ_HOURS_AFTER = 24;

/**
 * Escritura y lectura de la Historia Clínica (ENG-57).
 *
 * Es la pieza compartida sobre la que se apoyan ENG-58 (agregar una entrada),
 * ENG-59 (el paciente ve su HC), ENG-60 (el profesional ve la del paciente) y
 * ENG-100 (corregir una entrada). Ninguna de esas historias debería volver a
 * calcular un hash ni a resolver el número de secuencia por su cuenta.
 *
 * Los dos caminos de datos del proyecto, y por qué cada uno:
 *
 * - **Prisma (owner)** para ESCRIBIR. `clinical_record_entries` no tiene GRANT de
 *   INSERT para `authenticated` y no debe tenerlo: el `content_hash` se calcula
 *   sobre una forma canónica del contenido y el `created_at` entra a la
 *   preimagen. Si el cliente pudiera insertar, podría sellar una entrada con una
 *   fecha que no es la real y la cadena la aceptaría, porque el hash cerraría
 *   igual. La fecha de un asiento clínico es justo lo que la Ley 26.529 pide que
 *   sea confiable.
 * - **PostgREST con el JWT del usuario** para LEER. La autoridad es RLS: el
 *   paciente ve su propia HC y nadie más. Cuando ENG-60 agregue la política del
 *   profesional, este mismo método la sirve sin tocar una línea.
 */

/** Tipos de entrada del enum `entry_type`. */
export type ClinicalEntryType =
  | 'CONSULTA'
  | 'DIAGNOSTICO'
  | 'PRESCRIPCION'
  | 'ESTUDIO'
  | 'CORRECCION';

/** Lo que aporta quien agrega una entrada. Todo lo demás lo pone el service. */
export interface NewClinicalEntry {
  patientId: string;
  /** Quien firma el asiento. Sale del JWT del profesional, nunca del body. */
  professionalId: string;
  entryType: ClinicalEntryType;
  /** Tipo de recurso FHIR R5 que hay en `content` (Observation, Condition…). */
  fhirResourceType: string;
  content: unknown;
  consultationId?: string | null;
  /** Entrada que esta corrige. La corregida NO se toca (ENG-100). */
  correctsEntryId?: string | null;
}

/** Autor del asiento, resuelto para poder mostrarlo (ENG-59). */
export interface EntryAuthor {
  firstName: string;
  lastName: string;
}

/** Entrada ya sellada y guardada. */
export interface ClinicalEntryView {
  id: string;
  patientId: string;
  professionalId: string;
  /**
   * Quién firmó el asiento, por nombre (ENG-59).
   *
   * El criterio pide que cada entrada muestre "el profesional", y un UUID no es
   * el profesional para un paciente. Se resuelve por Prisma y no con un embed de
   * PostgREST por el mismo motivo que `findCounterpart` en la videoconsulta: RLS
   * solo deja a cada uno leer su propia fila de `professionals`, así que a un
   * paciente el embed le devolvería `null`. La autorización ya la hizo RLS al
   * decidir qué entradas ve.
   *
   * `null` si el profesional no tiene perfil cargado — no debería pasar, pero es
   * una historia clínica: mejor mostrar la entrada sin el nombre que romper la
   * pantalla entera.
   */
  professional: EntryAuthor | null;
  sequenceNumber: number;
  entryType: string;
  fhirResourceType: string;
  content: unknown;
  consultationId: string | null;
  correctsEntryId: string | null;
  createdAt: string;
  contentHash: string;
  previousHash: string;
}

/**
 * Reintentos ante colisión de `sequence_number`.
 *
 * El spike ENG-45 dejó dicho que el reintento **no es opcional**: el `for update`
 * del trigger de enlace bloquea la fila cabeza, pero al despertar no reevalúa el
 * `limit 1` y sigue viendo la cabeza vieja. Lo que realmente impide el duplicado
 * es la unique `(patient_id, sequence_number)`, y eso significa que el segundo
 * escritor recibe un error y tiene que volver a leer la cabeza.
 *
 * Tres alcanza y sobra: la colisión requiere dos escrituras simultáneas sobre el
 * MISMO paciente, que hoy solo puede pasar si el profesional y el pipeline de IA
 * (EP-07) escriben a la vez.
 */
const MAX_APPEND_ATTEMPTS = 3;

/** `P2002` de Prisma: violación de una restricción unique. */
const PRISMA_UNIQUE_VIOLATION = 'P2002';

/**
 * `P2034` de Prisma: la base devolvió `40001` (serialization_failure). Es lo que
 * usa el trigger de la cadena cuando la cabeza se movió (ENG-100).
 */
const PRISMA_SERIALIZATION_FAILURE = 'P2034';

/** Mensaje del 409 de corregir dos veces la misma entrada (ENG-100). Lo usan el
 *  chequeo previo y la unique de `corrects_entry_id`, que tienen que decir lo
 *  mismo: para el profesional es el mismo error. */
const ALREADY_CORRECTED_MESSAGE =
  'Esa entrada ya tiene una corrección. Corregí la corrección más reciente, así queda claro cuál es el dato vigente.';

/**
 * Estados de turno que habilitan **escribir** en la HC del paciente.
 *
 * Se excluyen `CANCELADO` y `LIBERADO`: un turno que nunca ocurrió no es una
 * atención. Sin eso, un paciente que reserva y se arrepiente cinco minutos
 * después le deja a ese profesional permiso permanente de escritura sobre su
 * historia clínica — y como la tabla es append-only, lo que escriba no se puede
 * borrar.
 *
 * `COMPLETADO` y `NO_ASISTIO` sí entran, y `RESERVADO_SIN_PAGAR`/`CONFIRMADO`
 * también: el asiento se puede escribir durante la consulta, no solo después.
 */
const ATTENDED_STATUSES = [
  'RESERVADO_SIN_PAGAR',
  'CONFIRMADO',
  'COMPLETADO',
  'NO_ASISTIO',
] as const;

/**
 * Estados de turno que habilitan a un profesional a **leer** la HC del paciente
 * (ENG-60).
 *
 * **Lista de habilitados y no de excluidos**, y la diferencia importa:
 * `appointment_status` tiene seis valores y un `!== 'CANCELADO'` le abre la HC a
 * todo estado que se agregue después. Así, un valor nuevo empieza cerrado.
 *
 * Espeja `clinical_record_entries_select_assigned_professional`: si cambia uno,
 * tiene que cambiar el otro.
 *
 * **Es más chico que `ATTENDED_STATUSES`, y es deliberado.** `NO_ASISTIO`
 * habilita a escribir —"el paciente no vino" es un asiento legítimo— pero no a
 * leer la historia COMPLETA, con las entradas de todos los demás profesionales:
 * eso es una decisión de privacidad, y un paciente que no se presentó no la
 * habilita. La asimetría no deja a nadie encerrado, porque `assertCanReadFor`
 * admite además a quien firmó alguna entrada de esa historia.
 */
export const READABLE_APPOINTMENT_STATUSES = [
  'RESERVADO_SIN_PAGAR',
  'CONFIRMADO',
  'COMPLETADO',
] as const;

const ENTRY_SELECT = {
  id: true,
  patient_id: true,
  professional_id: true,
  sequence_number: true,
  entry_type: true,
  fhir_resource_type: true,
  content: true,
  consultation_id: true,
  corrects_entry_id: true,
  created_at: true,
  content_hash: true,
  previous_hash: true,
} as const;

/** Columnas que pide PostgREST. Espeja `ENTRY_SELECT`. */
const ENTRY_COLUMNS =
  'id, patient_id, professional_id, sequence_number, entry_type, fhir_resource_type, content, consultation_id, corrects_entry_id, created_at, content_hash, previous_hash';

@Injectable()
export class ClinicalRecordsService {
  private readonly logger = new Logger(ClinicalRecordsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
    private readonly cipher: ClinicalDataCipher,
  ) {}

  /**
   * Sella una entrada contra la cabeza de la cadena del paciente y la guarda.
   *
   * `now` es parámetro y no `new Date()` adentro por una razón concreta: el
   * timestamp entra a la preimagen del hash, así que tiene que ser exactamente el
   * mismo valor que se guarda. Tomarlo dos veces produciría un hash que no
   * corresponde a la fila.
   */
  async append(
    entry: NewClinicalEntry,
    now: Date = new Date(),
  ): Promise<ClinicalEntryView> {
    // Milisegundos, no microsegundos: la columna es `timestamptz(3)` y el `Date`
    // de JS no tiene más precisión que esa. Es el hallazgo bloqueante de ENG-45
    // — con `timestamptz(6)` el valor releído no coincide con el hasheado y la
    // entrada sale reportada como manipulada estando intacta.
    const createdAt = new Date(now.getTime());

    // Se resuelve ACÁ y no dentro del `try`: no depende de la fila, y si fallara
    // adentro el error quedaría tapado por el catch del `create` — el usuario
    // vería "no pudimos guardar la entrada" con la fila ya escrita.
    const author =
      (await this.resolveAuthors([entry.professionalId])).get(
        entry.professionalId,
      ) ?? null;

    // ENG-216: el id lo pone la aplicación porque el contenido se cifra atado a
    // su fila (AAD) y eso tiene que pasar antes del INSERT. Es el mismo en cada
    // reintento: una colisión de secuencia no escribe nada.
    const entryId = randomUUID();
    const storedContent = await this.cipher.sealJson(
      entry.patientId,
      clinicalContentAt(entryId),
      entry.content,
    );

    for (let attempt = 1; attempt <= MAX_APPEND_ATTEMPTS; attempt++) {
      const head = await this.headOf(entry.patientId);

      const sealed = appendEntry(
        {
          patientId: entry.patientId,
          professionalId: entry.professionalId,
          sequenceNumber: head.sequenceNumber + 1,
          entryType: entry.entryType,
          fhirResourceType: entry.fhirResourceType,
          content: entry.content,
          consultationId: entry.consultationId ?? null,
          correctsEntryId: entry.correctsEntryId ?? null,
          createdAt,
        },
        head.hash,
      );

      try {
        // El hash se calcula sobre el contenido en claro (`sealed`, ADR-020): la
        // cadena no depende de la clave, y rotarla no la rompe. Se guarda cifrado.
        const row = await this.prisma.clinicalRecordEntry.create({
          data: {
            id: entryId,
            patient_id: sealed.patientId,
            professional_id: sealed.professionalId,
            sequence_number: sealed.sequenceNumber,
            entry_type: sealed.entryType as ClinicalEntryType,
            fhir_resource_type: sealed.fhirResourceType,
            content: storedContent as never,
            consultation_id: sealed.consultationId ?? null,
            corrects_entry_id: sealed.correctsEntryId ?? null,
            created_at: sealed.createdAt,
            content_hash: sealed.contentHash,
            previous_hash: sealed.previousHash,
          },
          select: ENTRY_SELECT,
        });

        return toView({ ...row, content: sealed.content }, author);
      } catch (error) {
        if (
          (error as { code?: string }).code !== PRISMA_UNIQUE_VIOLATION &&
          !lostChainHeadRace(error)
        ) {
          this.logger.error(
            `No se pudo guardar la entrada de HC del paciente ${entry.patientId}: ${String(error)}`,
          );
          throw new InternalServerErrorException(
            'No pudimos guardar la entrada en la historia clínica. Probá de nuevo en unos minutos.',
          );
        }

        // La unique de `corrects_entry_id` (ENG-100) NO es una colisión de
        // secuencia: otra corrección de la misma entrada ganó. Reintentar con el
        // número siguiente es justo lo que dejaría dos correcciones hermanas.
        if (violatesUniqueOn(error, 'corrects_entry_id')) {
          throw new ConflictException(ALREADY_CORRECTED_MESSAGE);
        }

        // Alguien escribió en esta cadena entre que leímos la cabeza y guardamos.
        // Volver a intentar es correcto: la entrada es válida, solo le tocaba otro
        // número. Reintentar NO duplica nada — el que llegó primero ya tiene su
        // fila y esta todavía no existe.
        this.logger.warn(
          `Colisión de sequence_number en la HC del paciente ${entry.patientId} (intento ${attempt}/${MAX_APPEND_ATTEMPTS})`,
        );
      }
    }

    throw new ConflictException(
      'La historia clínica está recibiendo otra entrada en este momento. Probá de nuevo.',
    );
  }

  /**
   * Agrega una entrada firmada por un profesional a la HC de un paciente
   * (ENG-58).
   *
   * Es `append()` más las dos cosas que `append()` no puede saber: que quien
   * firma tenga derecho a escribir en esa historia, y cómo se traduce el
   * formulario a FHIR.
   */
  async addEntryAsProfessional(
    professionalId: string,
    patientId: string,
    dto: CreateClinicalEntryDto,
    now: Date = new Date(),
    /** ENG-214: el asiento sale del resumen de IA que el profesional revisó. */
    options: { aiAssisted?: boolean } = {},
  ): Promise<ClinicalEntryView> {
    await this.assertCanWriteFor(professionalId, patientId);

    if (dto.consultationId) {
      await this.assertConsultationBelongsTo(
        dto.consultationId,
        professionalId,
        patientId,
      );
    }

    // El mismo instante se usa para el recurso FHIR y para `created_at`, que
    // entra a la preimagen del hash. Si se tomaran por separado, el `date` del
    // recurso y la fecha de la fila diferirían por unos milisegundos y el asiento
    // diría dos cosas distintas sobre cuándo se escribió.
    const at = new Date(now.getTime());

    return this.append(
      {
        patientId,
        professionalId,
        entryType: dto.entryType,
        fhirResourceType: CLINICAL_ENTRY_RESOURCE_TYPE,
        content: toClinicalImpression(
          dto,
          { patientId, professionalId },
          at,
          undefined,
          options,
        ),
        consultationId: dto.consultationId ?? null,
      },
      at,
    );
  }

  /**
   * Corrige una entrada ya escrita agregando un asiento nuevo (ENG-100).
   *
   * **No hay UPDATE en ningún lado, y es el punto entero de la historia.** La
   * entrada original queda intacta, con su hash y su lugar en la cadena; la
   * corrección es una entrada más, de tipo `CORRECCION`, que la referencia por
   * `corrects_entry_id`. Así lo exige el art. 15 de la Ley 26.529 y así lo
   * impone la base: el trigger `clinical_record_entries_no_mutation` (ENG-57)
   * rechaza cualquier UPDATE incluso viniendo del owner.
   *
   * La cadena no necesita nada especial: la corrección se sella contra la cabeza
   * como cualquier otra entrada y `corrects_entry_id` entra a la preimagen
   * (`PREIMAGE_COLUMNS`), así que reapuntar una corrección a otra entrada rompe
   * el hash.
   *
   * ## Quién puede corregir: el que firmó, y solo esa entrada
   *
   * **No se llama a `assertCanWriteFor`**, a diferencia del alta, y es
   * deliberado. Ser el autor de la entrada es un gate más fuerte que tener un
   * turno vigente —haber firmado prueba que en su momento pudo escribir— y
   * además el turno se puede caer DESPUÉS del asiento: turno `CONFIRMADO`,
   * entrada escrita, el paciente cancela. Con la validación del alta, ese
   * profesional no podría corregir nunca su propio error y el dato equivocado
   * quedaría en la HC para siempre, que es exactamente lo que este endpoint
   * viene a evitar. Es el mismo razonamiento del segundo camino de
   * `assertCanReadFor`.
   *
   * Que sea el autor y no cualquier profesional del paciente también importa: si
   * otro pudiera "corregir" un asiento ajeno estaría contradiciendo por escrito
   * a un colega sobre su propia firma, y para eso existe una entrada nueva, no
   * una corrección.
   */
  async correctEntryAsProfessional(
    professionalId: string,
    patientId: string,
    entryId: string,
    dto: CorrectClinicalEntryDto,
    now: Date = new Date(),
  ): Promise<ClinicalEntryView> {
    const corrected = await this.loadCorrectableEntry(
      professionalId,
      patientId,
      entryId,
    );

    // Un solo instante para el recurso FHIR y para `created_at`, por el mismo
    // motivo que en el alta: los dos tienen que decir lo mismo sobre cuándo se
    // escribió el asiento.
    const at = new Date(now.getTime());

    return this.append(
      {
        patientId,
        professionalId,
        entryType: 'CORRECCION',
        fhirResourceType: CLINICAL_ENTRY_RESOURCE_TYPE,
        content: toClinicalImpression(dto, { patientId, professionalId }, at, {
          correctsEntryId: corrected.id,
          reason: dto.correctionReason,
        }),
        // Se hereda de la entrada corregida en vez de aceptarse del cuerpo. La
        // corrección pertenece a la misma consulta que el asiento que corrige, y
        // la original ya pasó por `assertConsultationBelongsTo` cuando se
        // escribió, así que el valor heredado es válido por construcción.
        consultationId: corrected.consultation_id,
        correctsEntryId: corrected.id,
      },
      at,
    );
  }

  /**
   * Busca la entrada a corregir y verifica las tres condiciones para corregirla.
   *
   * El orden de los chequeos es el que no filtra información:
   *
   * 1. **404** si no existe o es de otro paciente — la misma respuesta para los
   *    dos casos, así que un profesional no puede usar este endpoint para
   *    averiguar si un UUID cualquiera es una entrada de HC de alguien más.
   * 2. **403** si existe en esta historia pero la firmó otro profesional. Acá sí
   *    se distingue, y no cuesta nada: para llegar hasta este punto ya hay que
   *    tener el id de una entrada de un paciente cuya HC este profesional puede
   *    leer.
   * 3. **409** si esa entrada ya tiene una corrección.
   *
   * ## Por qué no se puede corregir dos veces la misma entrada
   *
   * Nada en la base lo impide: podrían existir dos `CORRECCION` apuntando al
   * mismo asiento. El problema es que entonces **la pregunta "cuál es el dato
   * vigente" deja de tener respuesta** — dos correcciones hermanas, las dos
   * válidas, las dos firmadas, sin orden entre ellas más que el reloj.
   *
   * Exigir que se corrija la corrección más reciente convierte el historial en
   * una cadena lineal: original → corrección → corrección de la corrección, y la
   * última es la vigente. No se pierde nada, porque una corrección se corrige
   * igual que cualquier otra entrada.
   *
   * Las comparaciones de UUID van por `sameUuid` y no por `===`: `ParseUUIDPipe`
   * acepta mayúsculas y un cliente puede mandarlas —`UUID().uuidString` de iOS
   * las devuelve así—. Es el mismo bug que `readPatientRecord` documenta haber
   * tenido sobre `patientId`.
   */
  private async loadCorrectableEntry(
    professionalId: string,
    patientId: string,
    entryId: string,
  ): Promise<{ id: string; consultation_id: string | null }> {
    const entry = await this.prisma.clinicalRecordEntry.findUnique({
      where: { id: entryId },
      select: {
        id: true,
        patient_id: true,
        professional_id: true,
        consultation_id: true,
        corrected_by: { select: { id: true } },
      },
    });

    if (!entry || !sameUuid(entry.patient_id, patientId)) {
      throw new NotFoundException(
        'La entrada que querés corregir no está en la historia clínica de este paciente.',
      );
    }

    if (!sameUuid(entry.professional_id, professionalId)) {
      throw new ForbiddenException(
        'Solo el profesional que firmó una entrada puede corregirla. Si el dato es tuyo y está mal, agregá una entrada nueva.',
      );
    }

    // Atajo para el caso común, con un mensaje claro. NO es lo que impide el
    // duplicado: entre esta lectura y el INSERT otra corrección puede entrar.
    // Eso lo cierra la unique sobre `corrects_entry_id`, que `append()` traduce
    // al mismo 409.
    if (entry.corrected_by) {
      throw new ConflictException(ALREADY_CORRECTED_MESSAGE);
    }

    return { id: entry.id, consultation_id: entry.consultation_id };
  }

  /**
   * La consulta referenciada tiene que ser de un turno de este par.
   *
   * La FK de `consultation_id` solo exige que el id **exista**, así que sin este
   * chequeo una entrada de la HC de A podía quedar apuntando a una consulta de
   * B: dos historias clínicas cruzadas de forma permanente, porque la tabla es
   * append-only y `consultation_id` entra a la preimagen del hash (ENG-45).
   *
   * También arregla el otro lado: un id inexistente moría como `P2003` dentro de
   * `append()`, que solo trata `P2002`, y salía como un 500 "probá de nuevo en
   * unos minutos" — invitando a reintentar algo que nunca iba a funcionar.
   */
  private async assertConsultationBelongsTo(
    consultationId: string,
    professionalId: string,
    patientId: string,
  ): Promise<void> {
    const consultation = await this.prisma.consultation.findFirst({
      where: {
        id: consultationId,
        appointment: {
          professional_id: professionalId,
          patient_id: patientId,
        },
      },
      select: { id: true },
    });

    if (!consultation) {
      throw new BadRequestException(
        'La consulta indicada no corresponde a un turno tuyo con este paciente.',
      );
    }
  }

  /**
   * Un profesional solo puede escribir en la HC de un paciente con el que tiene
   * o tuvo un turno.
   *
   * Sin esto, cualquier profesional validado podría agregar un asiento a la
   * historia de cualquier paciente del sistema con solo saber su UUID — y como la
   * tabla es append-only, ese asiento **no se podría borrar nunca**. La regla es
   * de negocio y cruza dos tablas, así que vive acá y no en una policy: RLS
   * decide sobre la fila que se toca, no sobre la relación entre dos personas.
   *
   * Se aceptan los turnos en curso y los pasados —ver `ATTENDED_STATUSES`—:
   * el criterio de aceptación pide el formulario disponible "durante y después
   * de la consulta", y un profesional que atendió a alguien hace un mes sigue
   * teniendo que poder ampliar ese registro.
   *
   * Lo que NO cuenta es un turno `CANCELADO` o `LIBERADO`: ahí no hubo atención.
   * Tomarlos como vínculo dejaría que un paciente que reservó y se arrepintió
   * cinco minutos después le habilite a ese profesional escribir en su historia
   * clínica para siempre.
   */
  private async assertCanWriteFor(
    professionalId: string,
    patientId: string,
  ): Promise<void> {
    const appointment = await this.prisma.appointment.findFirst({
      where: {
        professional_id: professionalId,
        patient_id: patientId,
        status: { in: [...ATTENDED_STATUSES] },
      },
      select: { id: true },
    });

    if (!appointment) {
      throw new ForbiddenException(
        'Solo podés escribir en la historia clínica de un paciente al que atendiste.',
      );
    }
  }

  /**
   * Cabeza actual de la cadena del paciente: su último hash y su número.
   *
   * Una cadena vacía devuelve el hash génesis y secuencia 0, así que la primera
   * entrada sale con `sequence_number` 1 encadenada contra los 64 ceros — que es
   * exactamente lo que valida el trigger.
   */
  async headOf(
    patientId: string,
  ): Promise<{ hash: string; sequenceNumber: number }> {
    const head = await this.prisma.clinicalRecordEntry.findFirst({
      where: { patient_id: patientId },
      orderBy: { sequence_number: 'desc' },
      select: { sequence_number: true, content_hash: true },
    });

    return head
      ? {
          hash: head.content_hash,
          sequenceNumber: Number(head.sequence_number),
        }
      : { hash: GENESIS_HASH, sequenceNumber: 0 };
  }

  /**
   * Historia clínica de un paciente, de la entrada más vieja a la más nueva.
   *
   * Se lee con el JWT de quien pregunta: **RLS es la autorización**. Tres
   * políticas de SELECT se suman sobre esta tabla: el paciente ve lo suyo
   * (ENG-57), el profesional ve lo que firmó (ENG-58) y el profesional con un
   * turno no cancelado ve la HC completa de ese paciente (ENG-60).
   *
   * Este método NO decide quién puede leer: devuelve lo que RLS deje pasar. El
   * 403 y la auditoría los pone `readPatientRecord`, que es el camino que usa el
   * controller. Llamar a este método directo saltea el registro de acceso.
   *
   * El orden es por `sequence_number` y no por `created_at`: la secuencia es la
   * que define la cadena, y dos entradas pueden compartir el milisegundo.
   */
  async listForPatient(
    accessToken: string,
    patientId: string,
  ): Promise<ClinicalEntryView[]> {
    const client = this.supabase.getClientForToken(accessToken);

    const { data, error } = await client
      .from('clinical_record_entries')
      .select(ENTRY_COLUMNS)
      .eq('patient_id', patientId)
      .order('sequence_number', { ascending: true });

    if (error) {
      throw new InternalServerErrorException(
        'No pudimos cargar la historia clínica. Probá de nuevo en unos minutos.',
      );
    }

    const rows = await this.openRows(
      patientId,
      (data ?? []) as unknown as (ChainEntryRow & { id: string })[],
    );
    const authors = await this.resolveAuthors(
      rows.map((row) => row.professional_id),
    );

    return rows.map((row) =>
      toView(row, authors.get(row.professional_id) ?? null),
    );
  }

  /**
   * Nombres de los profesionales que firmaron estas entradas (ENG-59).
   *
   * Una sola consulta para toda la lista, no una por entrada: una HC con veinte
   * asientos de tres profesionales distintos son tres nombres, no veinte
   * lecturas.
   *
   * Va por Prisma —que corre como owner— y no por un embed de PostgREST porque
   * RLS solo deja a cada uno leer su propia fila de `professionals`: a un
   * paciente el embed le devolvería `null` en todas. Quién puede ver estas
   * entradas ya lo decidió RLS al listarlas; esto solo completa el nombre de
   * quien las firmó.
   */
  private async resolveAuthors(
    professionalIds: string[],
  ): Promise<Map<string, EntryAuthor>> {
    const unique = [...new Set(professionalIds)];
    if (unique.length === 0) return new Map();

    const rows = await this.prisma.professional.findMany({
      where: { profile_id: { in: unique } },
      select: { profile_id: true, first_name: true, last_name: true },
    });

    return new Map(
      rows.map((row) => [
        row.profile_id,
        { firstName: row.first_name, lastName: row.last_name },
      ]),
    );
  }

  /**
   * Lee la HC de un paciente dejando registro de quién la abrió (ENG-60).
   *
   * Es el camino que usa el controller. Hace tres cosas que `listForPatient` no
   * hace, y que son el contenido de esta historia:
   *
   * 1. **Corta con 403** a quien no tiene relación con el paciente, en vez de
   *    devolverle una lista vacía.
   * 2. **Registra el acceso** en `audit_logs`.
   * 3. Distingue al paciente leyendo lo suyo del profesional leyendo lo ajeno.
   *
   * Sobre el 403: ENG-58 devolvía `[]` a propósito, para no confirmarle a un
   * tercero que ese paciente tiene historia clínica. El criterio de aceptación de
   * ENG-60 pide 403 explícito y esa es la decisión que se tomó.
   *
   * **No cuesta privacidad**: el 403 es el mismo para un paciente real sin
   * relación, para un profesional y para un UUID que no existe — mismo status y
   * mismo mensaje, que además no dice nada de la HC en sí. No hay ninguna
   * respuesta que distinga "existe" de "no existe", así que esto no es un oráculo
   * de existencia. (Una versión anterior de este comentario decía lo contrario y
   * asumía un costo que el código no tiene.)
   */
  async readPatientRecord(
    viewerId: string,
    accessToken: string,
    patientId: string,
  ): Promise<ClinicalEntryView[]> {
    // `patientId` es el `profile_id` del paciente, el mismo valor que el `sub`
    // del JWT: si coinciden, es el paciente leyendo su propia historia y no hay
    // relación que validar.
    //
    // Se compara con `sameUuid` y no con `===` por el bug que ese helper
    // documenta: el dueño de la historia mandando su UUID en mayúsculas caía por
    // el camino del profesional y recibía 403 sobre su propia HC.
    const asPatient = sameUuid(viewerId, patientId);

    if (!asPatient) {
      await this.assertCanReadFor(viewerId, patientId);
    }

    const entries = await this.listForPatient(accessToken, patientId);

    await this.recordAccess(viewerId, patientId, asPatient, entries.length);

    return entries;
  }

  /**
   * Alergias, medicación y condiciones del paciente, para la columna de la
   * videoconsulta (ENG-191).
   *
   * Son los mismos datos vitales que el paciente carga para su MediPass
   * (ENG-136), con el mismo armado defensivo (`toVitalBlock`), menos el
   * contacto de emergencia: en una consulta programada no hace falta, y lo que
   * no hace falta no se entrega (ni se lee de la base, ver `VITAL_SIN_CONTACTO`).
   *
   * **Acceso más angosto que la HC** (review de #115): esta lectura va por
   * Prisma, sin RLS detrás, así que el control de acá es el único. El
   * profesional necesita un turno `CONFIRMADO` con el paciente cuya consulta
   * esté en curso o haya terminado hace poco (`assertInConsultation`). No
   * alcanzan un turno sin pagar a futuro ni haber firmado una entrada hace
   * años, que sí habilitan la HC.
   *
   * La lectura se audita como una lectura de la HC (`CLINICAL_RECORD_READ`,
   * `scope: vital`): así aparece en "Quién miró mi historia" (ENG-165) y en el
   * export de datos, como pide la Ley 26.529. Falla cerrado igual que
   * `recordAccess`.
   */
  async readPatientVital(
    viewerId: string,
    patientId: string,
    now: Date = new Date(),
  ): Promise<Omit<VitalBlock, 'contacto'>> {
    const asPatient = sameUuid(viewerId, patientId);
    if (!asPatient) {
      await this.assertInConsultation(viewerId, patientId, now);
    }

    const patient = await this.prisma.patient.findUnique({
      where: { profile_id: patientId },
      select: VITAL_SIN_CONTACTO,
    });
    // Con relación pero sin ficha cargada: no hay nada que mostrar todavía.
    if (!patient) {
      throw new NotFoundException(
        'Este paciente todavía no completó su ficha.',
      );
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          actor_id: viewerId,
          action: 'CLINICAL_RECORD_READ',
          resource_type: 'clinical_record_entries',
          resource_id: patientId,
          metadata: {
            role: asPatient ? 'PACIENTE' : 'PROFESIONAL',
            scope: 'vital',
          },
        },
      });
    } catch (error) {
      this.logger.error(
        `No se pudo auditar la lectura de los datos vitales de ${patientId} por ${viewerId}: ${String(error)}`,
      );
      throw new InternalServerErrorException(
        'No pudimos registrar el acceso a la ficha del paciente, así que no la mostramos. Probá de nuevo en unos minutos.',
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { contacto, ...vital } = toVitalBlock(
      { ...patient, emergency_contact: null },
      now,
    );
    return vital;
  }

  /**
   * El profesional tiene con el paciente un turno `CONFIRMADO` cuya consulta
   * está abierta o terminó hace poco: desde que abre la sala (10 minutos antes)
   * hasta {@link VITAL_READ_HOURS_AFTER} horas después del final, que es lo que
   * tarda en cargar la evolución.
   *
   * El 403 es el mismo para cualquier caso que no califica, como en la HC: no
   * dice si el paciente existe.
   */
  private async assertInConsultation(
    professionalId: string,
    patientId: string,
    now: Date,
  ): Promise<void> {
    // La duración es por turno: se acota por fecha en la consulta y se termina
    // de chequear la ventana exacta en memoria.
    const candidatos = await this.prisma.appointment.findMany({
      where: {
        professional_id: professionalId,
        patient_id: patientId,
        status: 'CONFIRMADO',
        scheduled_at: {
          lte: new Date(now.getTime() + JOIN_OPENS_MINUTES_BEFORE * 60_000),
          gte: new Date(
            now.getTime() - (VITAL_READ_HOURS_AFTER + 24) * 3_600_000,
          ),
        },
      },
      select: { scheduled_at: true, duration_minutes: true },
    });

    const enConsulta = candidatos.some((t) => {
      const { opensAt } = joinWindowFor(t.scheduled_at, t.duration_minutes);
      const fin = t.scheduled_at.getTime() + t.duration_minutes * 60_000;
      return (
        now >= opensAt &&
        now.getTime() <= fin + VITAL_READ_HOURS_AFTER * 3_600_000
      );
    });

    if (!enConsulta) {
      throw new ForbiddenException(
        'Solo podés ver la ficha de un paciente durante su consulta.',
      );
    }
  }

  /**
   * Exige una relación profesional-paciente para leer la HC.
   *
   * **Relación = un turno en un estado que implique consulta** (ver
   * `READABLE_APPOINTMENT_STATUSES`) **o haber firmado alguna entrada de esa
   * historia.**
   *
   * Espeja la condición de la política de RLS a propósito. La política es la
   * autoridad —es la que protege la lectura por PostgREST—, pero sola solo puede
   * devolver cero filas, y de una HC vacía no se distingue. Esta consulta es la
   * que permite contestar 403.
   *
   * ## Por qué el segundo camino
   *
   * Escribir y leer no exigen lo mismo, así que hay estados en los que un
   * profesional puede haber firmado un asiento y no calificar para leer:
   *
   *   - `NO_ASISTIO` está en `ATTENDED_STATUSES` pero no en
   *     `READABLE_APPOINTMENT_STATUSES`.
   *   - El estado del turno puede cambiar DESPUÉS de escribir: turno confirmado,
   *     POST de la entrada, el paciente cancela.
   *
   * En los dos casos, sin este segundo camino el gate cortaba con 403 antes de
   * que RLS entrara en juego y ese profesional no podía releer lo que él mismo
   * había escrito — el escenario que la migración de ENG-58 dice estar evitando,
   * reintroducido por acá.
   *
   * No amplía lo que se ve: quien pasa solo por este camino no tiene turno
   * vigente, así que `..._select_assigned_professional` no lo alcanza y RLS le
   * devuelve únicamente sus propias entradas vía `..._select_own_authored`. El
   * gate deja de mentirle; la autorización sigue siendo de la base.
   *
   * La consulta extra corre SOLO cuando no hay turno habilitante: el camino
   * normal —el profesional que está atendiendo— sigue costando una sola lectura.
   *
   * Es pública porque los documentos que aporta el paciente (ENG-164) se ven con
   * las mismas reglas que su HC.
   */
  async assertCanReadFor(
    professionalId: string,
    patientId: string,
  ): Promise<void> {
    const appointment = await this.prisma.appointment.findFirst({
      where: {
        professional_id: professionalId,
        patient_id: patientId,
        status: { in: [...READABLE_APPOINTMENT_STATUSES] },
      },
      select: { id: true },
    });

    if (appointment) return;

    const authored = await this.prisma.clinicalRecordEntry.findFirst({
      where: { patient_id: patientId, professional_id: professionalId },
      select: { id: true },
    });

    if (!authored) {
      throw new ForbiddenException(
        'Solo podés ver la historia clínica de un paciente con el que tenés un turno.',
      );
    }
  }

  /**
   * Deja constancia de un acceso a la HC en `audit_logs`.
   *
   * Es un requisito de la Ley 26.529 (el paciente tiene derecho a saber quién
   * miró su historia) y es lo que alimenta el "Historial de accesos" que el
   * diseño le muestra al paciente.
   *
   * **Falla cerrado a propósito**: si no se puede registrar el acceso, no se
   * entrega la HC. Un acceso sin registro es exactamente lo que la ley no
   * permite, y tragarse el error dejaría un hueco invisible en la bitácora. El
   * costo es real —una caída de la escritura de auditoría bloquea la lectura
   * clínica— y es el tradeoff que se eligió; si en operación resulta demasiado
   * caro, la salida es hacer durable la escritura (cola/outbox), no volverla
   * best-effort.
   *
   * Escribe por Prisma (owner) y no por PostgREST: `audit_logs` no tiene GRANT de
   * INSERT para `authenticated`, y no debe tenerlo — si el cliente pudiera
   * escribir su propia bitácora, podría no escribirla.
   */
  private async recordAccess(
    actorId: string,
    patientId: string,
    asPatient: boolean,
    entryCount: number,
  ): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          actor_id: actorId,
          action: 'CLINICAL_RECORD_READ',
          resource_type: 'clinical_record_entries',
          // El recurso auditado es la HC, y la HC es del paciente: por eso va el
          // paciente y no cada entrada. Una lectura es un evento, no N.
          resource_id: patientId,
          metadata: {
            // Permite separar "el paciente miró lo suyo" de "un profesional miró
            // la HC de un paciente", que es lo único que el paciente quiere ver
            // en su historial de accesos.
            role: asPatient ? 'PACIENTE' : 'PROFESIONAL',
            entryCount,
          },
        },
      });
    } catch (error) {
      this.logger.error(
        `No se pudo auditar el acceso de ${actorId} a la HC de ${patientId}: ${String(error)}`,
      );
      throw new InternalServerErrorException(
        'No pudimos registrar el acceso a la historia clínica, así que no la mostramos. Probá de nuevo en unos minutos.',
      );
    }
  }

  /**
   * Deja constancia de que alguien descargó la HC en PDF (ENG-231).
   *
   * Mismas reglas que la lectura: el paciente exporta la suya; un profesional,
   * solo la de un paciente cuya HC puede leer (`assertCanReadFor`). Falla
   * cerrado igual que `recordAccess`: sin registro, la web no genera el PDF.
   */
  async recordExport(
    viewerId: string,
    patientId: string,
    exported: { entryCount: number; filtered: boolean },
  ): Promise<void> {
    const asPatient = sameUuid(viewerId, patientId);
    if (!asPatient) {
      await this.assertCanReadFor(viewerId, patientId);
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          actor_id: viewerId,
          action: 'CLINICAL_RECORD_EXPORT',
          resource_type: 'clinical_record_entries',
          resource_id: patientId,
          metadata: {
            role: asPatient ? 'PACIENTE' : 'PROFESIONAL',
            entryCount: exported.entryCount,
            filtered: exported.filtered,
          },
        },
      });
    } catch (error) {
      this.logger.error(
        `No se pudo auditar la exportación de ${viewerId} de la HC de ${patientId}: ${String(error)}`,
      );
      throw new InternalServerErrorException(
        'No pudimos registrar la descarga de la historia clínica, así que no la generamos. Probá de nuevo en unos minutos.',
      );
    }
  }

  /**
   * Recalcula la cadena de un paciente y dice si está íntegra.
   *
   * Es la verificación **puntual** —al abrir una HC, antes de agregarle algo—, no
   * la auditoría periódica: esa es ENG-85, que además compara contra el snapshot
   * de la cabeza para detectar truncado y reescritura, cosas que una cadena
   * aislada no puede ver por sí sola.
   */
  async verifyPatientChain(patientId: string): Promise<ChainVerification> {
    const rows = await this.prisma.clinicalRecordEntry.findMany({
      where: { patient_id: patientId },
      orderBy: { sequence_number: 'asc' },
      select: ENTRY_SELECT,
    });

    // Un contenido cifrado que no autentica fue alterado: para la cadena es lo
    // mismo que un contenido cambiado en claro.
    const openValue = await this.cipher.openerFor(patientId);
    const entries: ChainEntry[] = [];
    for (const row of rows) {
      try {
        entries.push(
          chainEntryFromRow({
            ...(row as ChainEntryRow),
            content: openValue(clinicalContentAt(row.id), row.content),
          }),
        );
      } catch (error) {
        if (!(error instanceof DecryptionError)) throw error;
        return {
          valid: false,
          entries: rows.length,
          failure: {
            sequenceNumber: Number(row.sequence_number),
            reason: 'CONTENT_TAMPERED',
            expected: row.content_hash,
            found: 'contenido cifrado ilegible',
          },
        };
      }
    }
    return verifyChain(entries);
  }

  /**
   * Descifra el contenido de las filas de UN paciente (ENG-216). Lo que está en
   * claro (las entradas de antes del cifrado) pasa igual.
   *
   * Si algo no se puede descifrar, la HC no se muestra a medias: falla entera,
   * con un mensaje para la persona y el detalle (sin contenido) en el log.
   */
  private async openRows<T extends { id: string; content: unknown }>(
    patientId: string,
    rows: T[],
  ): Promise<T[]> {
    try {
      const openValue: PatientOpener = await this.cipher.openerFor(patientId);
      return rows.map((row) => ({
        ...row,
        content: openValue(clinicalContentAt(row.id), row.content),
      }));
    } catch (error) {
      this.logger.error(
        `No se pudo descifrar la HC del paciente ${patientId}: ${(error as Error).name}: ${(error as Error).message}`,
      );
      throw new InternalServerErrorException(
        'No pudimos cargar la historia clínica. Probá de nuevo en unos minutos.',
      );
    }
  }
}

/**
 * Si el trigger de la cadena rechazó la fila porque otra escritura cambió la
 * cabeza entre que la leímos y la guardamos.
 *
 * Es la misma colisión que el `P2002` de `(patient_id, sequence_number)`, que es
 * la que detecta la unique. Cuál de las dos frena a la segunda escritura depende
 * del momento:
 *
 *   - Si el trigger corre mientras la primera todavía no confirmó, el
 *     `for update` lo hace esperar, relee la cabeza vieja y deja pasar la fila.
 *     Ahí la frena la unique y llega `P2002`.
 *   - Si corre cuando la primera ya confirmó, ve la cabeza nueva y rechaza la
 *     fila él mismo con `sequence_number no contiguo`.
 *
 * Sin esto, el segundo caso salía como 500 y el integration test de dos
 * correcciones simultáneas (ENG-100) fallaba según cómo se intercalaran.
 *
 * Ese `raise` usa `40001` (`serialization_failure`, "perdiste la carrera,
 * reintentá"; migración de ENG-100), que Prisma informa como `P2034`. Se detecta
 * por `code` y no por el texto del mensaje, así que no depende de la redacción
 * del `raise` ni del formato interno del engine.
 *
 * `previous_hash no coincide` queda afuera a propósito: con el número contiguo,
 * la cabeza es la misma fila que leyó `headOf()`, así que un hash distinto no es
 * una carrera sino un bug de sellado o una cadena manipulada. Sigue en `23514` y
 * sale como 500 con `logger.error`: es justo la señal de integridad que la
 * cadena tiene que hacer ruidosa. Tampoco se reintentan los otros `23514` del
 * trigger (cruzar historias, génesis mal formado): son errores de la entrada.
 */
function lostChainHeadRace(error: unknown): boolean {
  return (error as { code?: string }).code === PRISMA_SERIALIZATION_FAILURE;
}

/**
 * Si un `P2002` vino de la unique sobre `column`.
 *
 * Prisma informa la restricción en `meta.target`, que según el motor llega como
 * la lista de columnas (`['corrects_entry_id']`) o como el nombre del índice
 * (`clinical_record_entries_corrects_entry_id_key`). Se aceptan las dos formas.
 */
function violatesUniqueOn(error: unknown, column: string): boolean {
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  if (Array.isArray(target)) return target.includes(column);
  return typeof target === 'string' && target.includes(column);
}

/**
 * Compara dos UUID sin distinguir mayúsculas.
 *
 * Postgres compara `uuid` sin distinguir caso, pero en JS son strings.
 * `ParseUUIDPipe` acepta el UUID en mayúsculas (su regex lleva flag `/i`) y hay
 * clientes que los mandan así —`UUID().uuidString` de iOS—, así que un `===` a
 * secas rechaza valores que la base considera iguales. Ya pasó una vez: el dueño
 * de una HC recibía 403 sobre su propia historia.
 */
export function sameUuid(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Fila de la base → objeto que sale por la API. */
function toView(
  row: ChainEntryRow & { id: string },
  author: EntryAuthor | null = null,
): ClinicalEntryView {
  const entry: ChainEntry = chainEntryFromRow(row);

  return {
    id: row.id,
    patientId: entry.patientId,
    professionalId: entry.professionalId,
    professional: author,
    sequenceNumber: entry.sequenceNumber,
    entryType: entry.entryType,
    fhirResourceType: entry.fhirResourceType,
    content: entry.content,
    consultationId: entry.consultationId ?? null,
    correctsEntryId: entry.correctsEntryId ?? null,
    createdAt: entry.createdAt.toISOString(),
    contentHash: entry.contentHash,
    previousHash: entry.previousHash,
  };
}
