import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Param,
  Patch,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ParseUuidPipe } from '../common/http/parse-uuid.pipe';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { requireAuth } from '../common/http/require-auth';
import { XLSX_CONTENT_TYPE } from '../common/excel/excel';
import { PeriodQueryDto } from '../common/time/period.dto';
import {
  AdminEarningsService,
  type AdminEarningsView,
} from './admin-earnings.service';
import {
  AdminService,
  type AdminProfessionalDetail,
  type AdminProfessionalPage,
  type AdminProfile,
  type LicenseQueueItem,
} from './admin.service';
import { AccountReasonDto } from './dto/account-reason.dto';
import { DecideLicenseDto } from './dto/decide-license.dto';
import { LicenseCheckService } from './license-registry/license-check.service';
import {
  LicenseRecheckService,
  type LicenseReviewItem,
} from './license-registry/license-recheck.service';
import { LicenseQueueQueryDto } from './dto/license-queue-query.dto';
import { ListProfessionalsAdminQueryDto } from './dto/list-professionals-query.dto';
import {
  PlatformSettingsService,
  type PlatformSettingsView,
} from './platform-settings.service';
import {
  PlatformStatsService,
  type PlatformStats,
} from './platform-stats.service';
import {
  ProfessionalSuspensionService,
  type SuspensionImpact,
} from './professional-suspension.service';
import { ProfessionalDebtsService } from '../professional-debts/professional-debts.service';
import {
  PaymentReconciliationService,
  type ReconciliationIssueView,
} from '../payments/payment-reconciliation.service';
import { ReturnRefundDto } from './dto/return-refund.dto';
import { SettleDebtDto } from './dto/settle-debt.dto';
import { ManualRefundsService } from '../payments/manual-refunds.service';
import { UpdatePlatformSettingsDto } from './dto/update-platform-settings.dto';

/**
 * Administración de la plataforma (ENG-220): todo lo de `/admin` es solo para
 * el rol `ADMINISTRADOR`, el equipo de MediConnect. El guard va a nivel de
 * controller, así ningún endpoint nuevo queda abierto por olvido.
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMINISTRADOR')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly suspension: ProfessionalSuspensionService,
    private readonly platform: PlatformStatsService,
    private readonly debts: ProfessionalDebtsService,
    private readonly earnings: AdminEarningsService,
    private readonly reconciliation: PaymentReconciliationService,
    private readonly settings: PlatformSettingsService,
    private readonly manualRefunds: ManualRefundsService,
    private readonly licenseChecks: LicenseCheckService,
    private readonly licenseReviews: LicenseRecheckService,
  ) {}

  /**
   * `GET /admin/me`: quién administra. La web lo usa para confirmar el acceso
   * al panel con el backend, no solo con el rol que tiene en memoria.
   */
  @Get('me')
  me(@Req() req: Request): Promise<AdminProfile> {
    return this.admin.profile(requireAuth(req).userId);
  }

  /**
   * `GET /admin/stats?from=&to=` (ENG-195): las métricas de la plataforma y la
   * última verificación de integridad de la historia clínica. Solo agregados.
   */
  @Get('stats')
  stats(@Query() query: PeriodQueryDto): Promise<PlatformStats> {
    return this.platform.get(query);
  }

  /**
   * `GET /admin/earnings?from=&to=` (ENG-251): recaudación por profesional del
   * período, con la misma cuenta que "Mis cobros" de cada uno.
   */
  @Get('earnings')
  earningsByProfessional(
    @Query() query: PeriodQueryDto,
  ): Promise<AdminEarningsView> {
    return this.earnings.list(query);
  }

  /** La misma tabla en Excel, con los totales al pie. */
  @Get('earnings/export')
  async exportEarnings(
    @Query() query: PeriodQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { filename, xlsx } = await this.earnings.exportXlsx(query);
    res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return new StreamableFile(xlsx);
  }

  /**
   * `GET /admin/reconciliation-issues` (ENG-254): las diferencias con
   * MercadoPago que encontró la conciliación diaria y siguen abiertas.
   */
  @Get('reconciliation-issues')
  reconciliationIssues(): Promise<ReconciliationIssueView[]> {
    return this.reconciliation.listOpen();
  }

  /**
   * `GET /admin/professionals/licenses?status=…` (ENG-192): la cola de
   * matrículas. Sin `status`, las pendientes.
   */
  @Get('professionals/licenses')
  licenses(@Query() query: LicenseQueueQueryDto): Promise<LicenseQueueItem[]> {
    return this.admin.licenseQueue(
      query.status ?? 'PENDIENTE_VALIDACION_MATRICULA',
    );
  }

  /**
   * `GET /admin/professionals/license-reviews` (ENG-245): las matrículas
   * validadas sobre las que el REFEPS cambió lo que informa y nadie revisó. Ruta
   * fija: va antes de `professionals/:id`.
   */
  @Get('professionals/license-reviews')
  licenseReviewsPending(): Promise<LicenseReviewItem[]> {
    return this.licenseReviews.pendingReviews();
  }

  /**
   * `POST /admin/professionals/:id/license-review/dismissal` (ENG-245): "Ya lo
   * revisé", la matrícula sigue validada. Para sacarlo de la plataforma está la
   * suspensión.
   */
  @Post('professionals/:id/license-review/dismissal')
  @HttpCode(HttpStatus.NO_CONTENT)
  dismissLicenseReview(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
  ): Promise<void> {
    return this.licenseReviews.dismiss(id, requireAuth(req).userId);
  }

  /**
   * `GET /admin/professionals?status=&q=&page=` (ENG-241): el listado, con la
   * actividad de cada uno. Va después de `professionals/licenses` a propósito:
   * las rutas fijas se registran antes que `professionals/:id`.
   */
  @Get('professionals')
  professionals(
    @Query() query: ListProfessionalsAdminQueryDto,
  ): Promise<AdminProfessionalPage> {
    return this.admin.listProfessionals(query);
  }

  /** `GET /admin/professionals/:id` (ENG-241): el detalle con su actividad. */
  @Get('professionals/:id')
  professional(
    @Param('id', ParseUuidPipe) id: string,
  ): Promise<AdminProfessionalDetail> {
    return this.admin.professionalDetail(id);
  }

  /**
   * `GET /admin/professionals/:id/suspension-preview` (ENG-241): cuántos
   * turnos se resolverían al suspenderlo, para mostrarlo antes de confirmar.
   */
  @Get('professionals/:id/suspension-preview')
  suspensionPreview(
    @Param('id', ParseUuidPipe) id: string,
  ): Promise<SuspensionImpact> {
    return this.suspension.preview(id);
  }

  /**
   * `PATCH /admin/professionals/:id/suspension` (ENG-241): suspende a un
   * profesional validado. Sus turnos pagados se reembolsan al 100 % y los
   * impagos se cancelan.
   */
  @Patch('professionals/:id/suspension')
  suspend(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: AccountReasonDto,
  ) {
    return this.suspension.suspend(requireAuth(req).userId, id, dto.reason);
  }

  /** `PATCH /admin/professionals/:id/reactivation` (ENG-241). */
  @Patch('professionals/:id/reactivation')
  reactivate(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: AccountReasonDto,
  ) {
    return this.suspension.reactivate(requireAuth(req).userId, id, dto.reason);
  }

  /**
   * `PATCH /admin/professionals/:id/license` (ENG-192): valida o rechaza la
   * matrícula de un profesional pendiente. 409 si ya tiene una decisión.
   */
  @Patch('professionals/:id/license')
  decideLicense(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: DecideLicenseDto,
  ) {
    return this.admin.decideLicense(requireAuth(req).userId, id, dto);
  }

  /**
   * `POST /admin/professionals/:id/license/registry-check` (ENG-244): vuelve a
   * consultar la matrícula en el REFEPS. Solo informa: no valida ni rechaza.
   * Con límite, porque la cuenta SISA tiene cuota.
   */
  @Post('professionals/:id/license/registry-check')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  checkLicenseRegistry(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
  ) {
    return this.licenseChecks.check(id, requireAuth(req).userId);
  }

  /**
   * `GET /admin/debts` (ENG-210, ADR-019 §5): deudas abiertas de los
   * profesionales, las que están por vencer primero.
   */
  @Get('debts')
  listDebts() {
    return this.debts.listOpen();
  }

  /**
   * `POST /admin/debts/:id/settlement`: el profesional saldó la deuda por
   * fuera. Salda el saldo entero y vuelve al catálogo si estaba afuera.
   */
  @Post('debts/:id/settlement')
  settleDebt(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: SettleDebtDto,
  ) {
    return this.debts.settleManually(requireAuth(req).userId, id, dto.note);
  }

  /**
   * `GET /admin/manual-refunds` (ENG-261): reembolsos que MercadoPago no pudo
   * devolver y que falta devolverle al paciente por fuera.
   */
  @Get('manual-refunds')
  listManualRefunds() {
    return this.manualRefunds.listPending();
  }

  /** `POST /admin/manual-refunds/:id/returned`: ya se le devolvió al paciente. */
  @Post('manual-refunds/:id/returned')
  markRefundReturned(
    @Req() req: Request,
    @Param('id', ParseUuidPipe) id: string,
    @Body() dto: ReturnRefundDto,
  ) {
    return this.manualRefunds.markReturned(
      requireAuth(req).userId,
      id,
      dto.note,
      dto.verifiedWithoutMercadoPago === true,
    );
  }

  /**
   * `GET /admin/settings` (ENG-258): la comisión y las reglas de deuda vigentes.
   */
  @Get('settings')
  platformSettings(): Promise<PlatformSettingsView> {
    return this.settings.get();
  }

  /**
   * `PATCH /admin/settings` (ENG-258): las cambia y lo deja en la auditoría.
   * Las comisiones rigen para las reservas nuevas y el plazo de baja, para las
   * deudas nuevas; el tope de recupero se aplica de inmediato, también a las
   * deudas abiertas.
   */
  @Patch('settings')
  updatePlatformSettings(
    @Req() req: Request,
    @Body() dto: UpdatePlatformSettingsDto,
  ): Promise<PlatformSettingsView> {
    return this.settings.update(requireAuth(req).userId, dto);
  }
}
