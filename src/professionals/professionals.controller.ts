import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { XLSX_CONTENT_TYPE } from '../common/excel/excel';
import { requireAuth } from '../common/http/require-auth';
import { CancellationPolicyService } from './cancellation-policy.service';
import { EarningsQueryDto } from './dto/earnings-query.dto';
import { StatsQueryDto } from './dto/stats-query.dto';
import { MyPatientsQueryDto } from './dto/my-patients-query.dto';
import { UpdateCancellationPolicyDto } from './dto/update-cancellation-policy.dto';
import { EarningsService } from './earnings.service';
import { UpdateProfessionalProfileDto } from './dto/update-professional-profile.dto';
import { ProfessionalStatsService } from './professional-stats.service';
import { MyPatientsService } from './my-patients.service';
import { ProfessionalsService } from './professionals.service';
import { CommissionService } from '../commission/commission.service';
import { PricePreviewQueryDto } from './dto/price-preview-query.dto';
import { ProfessionalDebtsService } from '../professional-debts/professional-debts.service';

/**
 * Tope DURO del interceptor, deliberadamente por encima del límite real de la foto
 * (`MAX_PHOTO_BYTES` = 2 MB, que valida el service). Multer corta acá para que un
 * archivo gigante no se bufferee en memoria, pero deja pasar la banda 2–8 MB para
 * que el 400 lo dé el service, que puede explicar el límite. Cuando corta Multer,
 * `@nestjs/platform-express` responde 413 y `PayloadTooLargeFilter` traduce el
 * mensaje (antes salía el "File too large" crudo, en inglés).
 */
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Subconjunto de los campos que Multer adjunta al archivo subido. Evita
 *  depender de `@types/multer` (Express.Multer.File) solo por estos 3 campos. */
interface UploadedPhoto {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

@Controller('professionals')
@UseGuards(JwtAuthGuard)
export class ProfessionalsController {
  constructor(
    private readonly professionals: ProfessionalsService,
    private readonly cancellationPolicy: CancellationPolicyService,
    private readonly earnings: EarningsService,
    private readonly stats: ProfessionalStatsService,
    private readonly myPatients: MyPatientsService,
    private readonly debts: ProfessionalDebtsService,
    private readonly commission: CommissionService,
  ) {}

  /**
   * "Mis cobros" (ENG-194): totales y cobros por turno del período, por fecha
   * de acreditación. Sin `from`/`to`, el mes en curso. Solo los propios: el id
   * sale del JWT.
   */
  @Get('me/earnings')
  getMyEarnings(@Req() req: Request, @Query() query: EarningsQueryDto) {
    const { userId } = requireAuth(req);
    return this.earnings.list(userId, query);
  }

  /**
   * ENG-212: al fijar el precio, cuánto le queda de cada consulta (primera y
   * siguientes) después de la comisión. Los porcentajes y el cálculo son los
   * del backend: el cliente no los repite.
   */
  @Get('me/price-preview')
  getPricePreview(@Req() req: Request, @Query() query: PricePreviewQueryDto) {
    requireAuth(req);
    return this.commission.preview(query.price);
  }

  /**
   * ENG-210 (ADR-019 §5): lo que el profesional le debe a la plataforma por
   * reembolsos que ella cubrió, cuánto se recuperó de cada cobro y desde
   * cuándo sale del catálogo si no lo salda. Solo las propias.
   */
  @Get('me/debts')
  getMyDebts(@Req() req: Request) {
    return this.debts.listMine(requireAuth(req).userId);
  }

  /** Las mismas filas que la tabla, todas, en Excel con los totales. */
  @Get('me/earnings/export')
  async exportMyEarnings(
    @Req() req: Request,
    @Query() query: EarningsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { userId } = requireAuth(req);
    const { filename, xlsx } = await this.earnings.exportXlsx(userId, query);
    res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return new StreamableFile(xlsx);
  }

  /**
   * "Mi actividad" (ENG-196): turnos por cómo terminaron, tasas de cancelación
   * y ausentismo, consultas por mes, pacientes y reseñas del período. Sin
   * `from`/`to`, los últimos tres meses. Solo los propios: el id sale del JWT,
   * y un paciente recibe 403.
   */
  @Get('me/stats')
  getMyStats(@Req() req: Request, @Query() query: StatsQueryDto) {
    const { userId } = requireAuth(req);
    return this.stats.get(userId, query);
  }

  /**
   * "Mis pacientes" (ENG-197): los pacientes cuya historia clínica el
   * profesional puede abrir, con su última consulta y su próximo turno. Solo
   * los propios: el id sale del JWT.
   */
  @Get('me/patients')
  getMyPatients(@Req() req: Request, @Query() query: MyPatientsQueryDto) {
    const { userId } = requireAuth(req);
    return this.myPatients.list(userId, query);
  }

  /** Los mismos pacientes que la tabla (filtros y orden incluidos), en Excel. */
  @Get('me/patients/export')
  async exportMyPatients(
    @Req() req: Request,
    @Query() query: MyPatientsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { userId } = requireAuth(req);
    const { filename, xlsx } = await this.myPatients.exportXlsx(userId, query);
    res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return new StreamableFile(xlsx);
  }

  @Get('me')
  getMyProfile(@Req() req: Request) {
    const { userId, accessToken } = requireAuth(req);
    return this.professionals.getMyProfile(accessToken, userId);
  }

  @Patch('me')
  updateMyProfile(
    @Req() req: Request,
    @Body() dto: UpdateProfessionalProfileDto,
  ) {
    const { userId, accessToken } = requireAuth(req);
    return this.professionals.updateMyProfile(accessToken, userId, dto);
  }

  @Post('me/photo')
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: MAX_UPLOAD_BYTES } }),
  )
  uploadPhoto(
    @Req() req: Request,
    @UploadedFile() file: UploadedPhoto | undefined,
  ) {
    const { userId, accessToken } = requireAuth(req);
    if (!file) {
      throw new BadRequestException('Adjuntá una imagen en el campo "photo".');
    }
    return this.professionals.uploadPhoto(accessToken, userId, file);
  }

  /**
   * La política de cancelación del profesional (ENG-67, HU-26).
   *
   * Devuelve siempre tres valores, con `configured: false` cuando son el default.
   * No crea la fila: abrir la pantalla no es configurar una política.
   */
  @Get('me/cancellation-policy')
  getMyCancellationPolicy(@Req() req: Request) {
    const { userId } = requireAuth(req);
    return this.cancellationPolicy.getMyPolicy(userId);
  }

  /**
   * Reemplaza la política de cancelación.
   *
   * `PUT` y no `PATCH` —a diferencia del perfil, que es parcial a propósito—
   * porque una política a medias no se puede evaluar: sin el porcentaje de la
   * ventana intermedia no hay forma de decidir cuánto devolverle a un paciente
   * que cancela ahí. Se reemplaza entera o no se toca.
   */
  @Put('me/cancellation-policy')
  replaceMyCancellationPolicy(
    @Req() req: Request,
    @Body() dto: UpdateCancellationPolicyDto,
  ) {
    const { userId } = requireAuth(req);
    return this.cancellationPolicy.replaceMyPolicy(userId, dto);
  }
}
