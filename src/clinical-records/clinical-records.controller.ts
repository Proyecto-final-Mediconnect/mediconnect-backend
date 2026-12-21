import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { requireAuth } from '../common/http/require-auth';
import { ClinicalRecordsService } from './clinical-records.service';
import { CorrectClinicalEntryDto } from './dto/correct-clinical-entry.dto';
import { CreateClinicalEntryDto } from './dto/create-clinical-entry.dto';
import { ExportClinicalRecordDto } from './dto/export-clinical-record.dto';

/**
 * Historia clínica de un paciente (ENG-58).
 *
 * Cuelga del paciente porque la HC **es del paciente**, no de la consulta ni del
 * turno: eso es lo que dice la Ley 26.529 y es lo que hace que el mismo recurso
 * sirva para las cuatro historias que lo van a consumir. Una entrada puede
 * referenciar la consulta que la originó (`consultationId`), pero la consulta no
 * es su dueña.
 */
@Controller('patients/:patientId/clinical-record')
@UseGuards(JwtAuthGuard)
export class ClinicalRecordsController {
  constructor(private readonly records: ClinicalRecordsService) {}

  /**
   * Entradas de la HC del paciente, de la más vieja a la más nueva.
   *
   * Un solo endpoint para los dos roles: **RLS decide qué devuelve**. El paciente
   * ve su historia completa (`..._select_own_patient`, ENG-57), el profesional ve
   * lo que firmó (`..._select_own_authored`, ENG-58) y, desde ENG-60, el
   * profesional con un turno que implique consulta con ese paciente
   * (`RESERVADO_SIN_PAGAR`, `CONFIRMADO` o `COMPLETADO`) ve la HC **completa**,
   * incluidas las entradas de otros profesionales.
   *
   * **ENG-60 cambió el 404-por-omisión de ENG-58 por un 403 explícito.** Este
   * endpoint devolvía `[]` a quien no podía ver nada, para no confirmarle a un
   * tercero que ese paciente tiene historia clínica. El criterio de aceptación de
   * ENG-60 pide 403 sin relación vigente y esa es la decisión que se tomó: el
   * profesional que se equivoca de paciente merece un error claro, no una HC
   * vacía que parece un paciente sin historia.
   *
   * El cambio **no cuesta privacidad**: la respuesta es idéntica —mismo status y
   * mismo mensaje— para un paciente real sin relación, para un profesional y para
   * un UUID que no existe, así que no hay forma de usarla para averiguar si un id
   * corresponde a alguien.
   *
   * Una HC realmente vacía sigue devolviendo `[]` con 200.
   *
   * Cada lectura deja registro en `audit_logs` (Ley 26.529): quién, de quién y
   * cuándo. Si no se puede registrar, no se devuelve la historia.
   */
  @Get()
  list(
    @Req() req: Request,
    @Param('patientId', new ParseUuidPipe({ version: '4' }))
    patientId: string,
  ) {
    const { userId, accessToken } = requireAuth(req);
    return this.records.readPatientRecord(userId, accessToken, patientId);
  }

  /**
   * Alergias, medicación y condiciones del paciente (ENG-191), para la columna
   * de la videoconsulta. Mismas reglas de acceso que la HC y la lectura queda
   * auditada. Va antes de `:entryId/...` por orden de rutas, aunque no chocan.
   */
  @Get('vital')
  // Cada lectura escribe una fila en `audit_logs`: el límite protege también
  // a esa tabla de un cliente en bucle (review de #115).
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  vital(
    @Req() req: Request,
    @Param('patientId', new ParseUuidPipe({ version: '4' }))
    patientId: string,
  ) {
    const { userId } = requireAuth(req);
    return this.records.readPatientVital(userId, patientId);
  }

  /**
   * Registra que alguien descargó la HC en PDF (ENG-231).
   *
   * El PDF lo arma la web con lo que ya leyó por el `GET`. Antes de entregarlo,
   * pide esto: mismas reglas de acceso que la lectura y una fila en
   * `audit_logs` (`CLINICAL_RECORD_EXPORT`). Si no se puede registrar, la web no
   * genera el archivo.
   */
  @Post('exports')
  // Cada pedido escribe una fila en `audit_logs`, como la lectura.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  async recordExport(
    @Req() req: Request,
    @Param('patientId', new ParseUuidPipe({ version: '4' }))
    patientId: string,
    @Body() dto: ExportClinicalRecordDto,
  ): Promise<void> {
    const { userId } = requireAuth(req);
    await this.records.recordExport(userId, patientId, dto);
  }

  /**
   * Agrega una entrada firmada por el profesional autenticado.
   *
   * El `professionalId` sale del JWT y nunca del cuerpo: es la autoría del
   * asiento clínico y entra a la preimagen del hash.
   *
   * Rate limit ajustado. No es por costo como en videoconsulta: es porque cada
   * request agrega una fila **que no se puede borrar**. Un cliente en loop dejaría
   * basura permanente en la historia clínica de un paciente.
   */
  @Post()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  add(
    @Req() req: Request,
    @Param('patientId', new ParseUuidPipe({ version: '4' }))
    patientId: string,
    @Body() dto: CreateClinicalEntryDto,
  ) {
    const { userId } = requireAuth(req);
    return this.records.addEntryAsProfessional(userId, patientId, dto);
  }

  /**
   * Corrige una entrada de la HC agregando un asiento nuevo (ENG-100).
   *
   * La ruta es `POST .../clinical-record/:entryId/corrections` y no un `PATCH`
   * sobre la entrada, porque **no se modifica nada**: se crea un recurso nuevo
   * que referencia al anterior. Un `PATCH` prometería lo que la tabla no puede
   * cumplir —el trigger de ENG-57 rechaza todo UPDATE— y el 405 llegaría después
   * de que el profesional ya escribió la corrección.
   *
   * Devuelve **201** con la entrada nueva. La original no viene en la respuesta:
   * no cambió, y el cliente la tiene del `GET`.
   *
   * Mismo rate limit que el alta y por el mismo motivo: cada request deja una
   * fila que no se puede borrar.
   */
  @Post(':entryId/corrections')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  correct(
    @Req() req: Request,
    @Param('patientId', new ParseUuidPipe({ version: '4' }))
    patientId: string,
    @Param('entryId', new ParseUuidPipe({ version: '4' }))
    entryId: string,
    @Body() dto: CorrectClinicalEntryDto,
  ) {
    const { userId } = requireAuth(req);
    return this.records.correctEntryAsProfessional(
      userId,
      patientId,
      entryId,
      dto,
    );
  }
}
