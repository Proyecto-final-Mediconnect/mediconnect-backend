import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { publicBaseUrl } from '../common/http/public-base-url';
import { requireAuth } from '../common/http/require-auth';
import { ListPatientDocumentsQueryDto } from './dto/list-patient-documents-query.dto';
import { UploadPatientDocumentDto } from './dto/upload-patient-document.dto';
import {
  MAX_DOCUMENT_BYTES,
  PatientDocumentsService,
  type UploadedDocumentFile,
} from './patient-documents.service';

/**
 * Documentación clínica previa que aporta el paciente (ENG-164).
 *
 * Las rutas `patients/me/...` van antes que `patients/:patientId/...` en el mismo
 * controller para que `me` nunca se tome como un id.
 */
@Controller()
@UseGuards(JwtAuthGuard)
export class PatientDocumentsController {
  constructor(private readonly documents: PatientDocumentsService) {}

  /**
   * Sube un documento propio: el archivo en `file` (PDF, JPG o PNG hasta 10 MB,
   * o un resumen de salud IPS en JSON hasta 1 MB) y sus datos como campos del
   * multipart.
   *
   * Rate limit como el alta de entradas de la HC: cada subida deja una fila y un
   * archivo que no se pueden borrar.
   */
  @Post('patients/me/documents')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  // Un byte más que el tope: lo que pase de 10 MB lo corta Multer, y el mensaje
  // claro lo da el service para el caso justo en el borde. El resto de los
  // límites acota lo que se bufferea en memoria: un archivo, los 4 campos del
  // DTO (con margen) y pocas partes.
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: MAX_DOCUMENT_BYTES + 1,
        files: 1,
        fields: 8,
        parts: 10,
        fieldSize: 4 * 1024,
      },
    }),
  )
  upload(
    @Req() req: Request,
    @UploadedFile() file: UploadedDocumentFile | undefined,
    @Body() dto: UploadPatientDocumentDto,
  ) {
    const { userId } = requireAuth(req);
    if (!file) {
      throw new BadRequestException('Adjuntá el archivo en el campo "file".');
    }
    return this.documents.upload(userId, file, dto);
  }

  @Get('patients/me/documents')
  listMine(@Req() req: Request, @Query() query: ListPatientDocumentsQueryDto) {
    const { userId } = requireAuth(req);
    return this.documents.listForPatient(userId, query);
  }

  /** Retira un documento propio: deja de verse, pero queda registrado. */
  @Delete('patients/me/documents/:documentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  withdraw(
    @Req() req: Request,
    @Param('documentId', new ParseUuidPipe({ version: '4' }))
    documentId: string,
  ) {
    const { userId } = requireAuth(req);
    return this.documents.withdraw(userId, documentId);
  }

  /** Los documentos de un paciente, para un profesional que puede leer su HC. */
  @Get('patients/:patientId/documents')
  listForPatient(
    @Req() req: Request,
    @Param('patientId', new ParseUuidPipe({ version: '4' }))
    patientId: string,
    @Query() query: ListPatientDocumentsQueryDto,
  ) {
    const { userId } = requireAuth(req);
    return this.documents.listFor(userId, patientId, query);
  }

  /**
   * El resumen de salud IPS de un documento, ordenado (ENG-246). Lo leen el
   * paciente y los profesionales que pueden leer su HC.
   */
  @Get('patient-documents/:documentId/ips')
  ipsSummary(
    @Req() req: Request,
    @Param('documentId', new ParseUuidPipe({ version: '4' }))
    documentId: string,
  ) {
    const { userId } = requireAuth(req);
    return this.documents.ipsSummary(userId, documentId);
  }

  /** Una URL de cinco minutos para abrir el archivo. */
  @Get('patient-documents/:documentId/download')
  download(
    @Req() req: Request,
    @Param('documentId', new ParseUuidPipe({ version: '4' }))
    documentId: string,
  ) {
    const { userId, accessToken } = requireAuth(req);
    return this.documents.downloadUrl(
      userId,
      accessToken,
      documentId,
      publicBaseUrl(req),
    );
  }
}
