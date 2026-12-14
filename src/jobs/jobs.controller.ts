import {
  LicenseRecheckService,
  type LicenseRecheckSummary,
} from '../admin/license-registry/license-recheck.service';
import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import {
  AiSummaryQueueService,
  type PurgeSummary,
  type QueueSweepSummary,
} from '../ai-summaries/ai-summary-queue.service';
import {
  StudyDraftsService,
  type StudyDraftPurgeSummary,
} from '../study-drafts/study-drafts.service';
import { AppointmentClosingService } from '../appointments/appointment-closing.service';
import {
  ProfessionalCancellationService,
  type ReprogramSweepSummary,
} from '../appointments/professional-cancellation.service';
import { UnpaidReleaseService } from '../appointments/unpaid-release.service';
import {
  CancellationRefundService,
  type RefundRetrySummary,
} from '../payments/cancellation-refund.service';
import { MediPassService } from '../medipass/medipass.service';
import {
  MercadoPagoAccountService,
  type TokenRefreshSummary,
} from '../payments/mercadopago-account.service';
import {
  AppointmentNotificationsService,
  type SendSummary,
} from '../notifications/appointment-notifications.service';
import {
  PushService,
  type ReceiptCheckSummary,
} from '../notifications/push.service';
import {
  PaymentReconciliationService,
  type ReconciliationSummary,
} from '../payments/payment-reconciliation.service';
import {
  SplitActivationNoticesService,
  type SplitActivationSummary,
} from '../notifications/split-activation-notices.service';
import { JobSecretGuard } from './job-secret.guard';
import {
  type JobStatus,
  JobRunnerService,
  type SkippedRun,
} from './job-runner.service';

/**
 * Tareas periódicas. Las dispara `pg_cron` desde Supabase
 * (`scripts/scheduler/pg-cron.sql`, ENG-228), con
 * `.github/workflows/scheduled-jobs.yml` como respaldo.
 *
 * Viven como endpoints y no como un cron dentro de Nest porque el plan gratis
 * de Render duerme el proceso: el request del scheduler lo despierta (y, al
 * llegar cada minuto, no lo deja dormirse). Cada endpoint tiene que ser
 * **idempotente**: el respaldo de GitHub puede coincidir con `pg_cron`, y un
 * reintento repite el request. Cada corrida queda en `job_runs` y dos corridas
 * del mismo job no se pisan (`JobRunnerService`).
 */
@Controller('internal/jobs')
@UseGuards(JobSecretGuard)
export class JobsController {
  constructor(
    private readonly unpaidRelease: UnpaidReleaseService,
    private readonly notifications: AppointmentNotificationsService,
    private readonly medipass: MediPassService,
    private readonly closing: AppointmentClosingService,
    private readonly runner: JobRunnerService,
    private readonly professionalCancellation: ProfessionalCancellationService,
    private readonly refunds: CancellationRefundService,
    private readonly paymentAccounts: MercadoPagoAccountService,
    private readonly splitActivation: SplitActivationNoticesService,
    private readonly aiSummaries: AiSummaryQueueService,
    private readonly push: PushService,
    private readonly reconciliation: PaymentReconciliationService,
    private readonly licenseRecheck: LicenseRecheckService,
    private readonly studyDrafts: StudyDraftsService,
  ) {}

  /**
   * Estado de cada job (ENG-228): última corrida, último OK y si está atrasado.
   * Devuelve 503 si alguno está atrasado, para que un `curl -f` lo detecte.
   */
  @Get('status')
  async status(): Promise<{ healthy: true; jobs: JobStatus[] }> {
    const jobs = await this.runner.status();
    if (jobs.some((j) => j.stale)) {
      throw new ServiceUnavailableException({ healthy: false, jobs });
    }
    return { healthy: true, jobs };
  }

  /** ENG-101: libera los turnos que no se pagaron en 15 minutos. */
  @Post('release-unpaid-appointments')
  @HttpCode(HttpStatus.OK)
  releaseUnpaidAppointments(): Promise<{ released: number } | SkippedRun> {
    return this.runner.run('release-unpaid-appointments', async () => {
      const ids = await this.unpaidRelease.releaseExpired();
      return { released: ids.length };
    });
  }

  /** ENG-68: confirmaciones pendientes y recordatorios a 24 h y a 1 h. */
  @Post('send-appointment-reminders')
  @HttpCode(HttpStatus.OK)
  sendAppointmentReminders(): Promise<SendSummary | SkippedRun> {
    return this.runner.run('send-appointment-reminders', () =>
      this.notifications.sendDue(),
    );
  }

  /**
   * Deja escrito el cierre de los accesos al MediPass que vencieron o se
   * cortaron (ENG-104). Idempotente: correrlo dos veces no cambia nada.
   */
  @Post('close-expired-medipass-sessions')
  @HttpCode(HttpStatus.OK)
  closeExpiredMediPassSessions(): Promise<{ closed: number } | SkippedRun> {
    return this.runner.run('close-expired-medipass-sessions', async () => ({
      closed: await this.medipass.closeExpiredSessions(),
    }));
  }

  /**
   * ENG-190: un mail por turno pidiendo la reseña, 3 horas después de que
   * cierra la sala. Idempotente: el envío se reclama en `notifications`.
   */
  @Post('send-review-requests')
  @HttpCode(HttpStatus.OK)
  sendReviewRequests(): Promise<SendSummary | SkippedRun> {
    return this.runner.run('send-review-requests', () =>
      this.notifications.sendReviewRequests(),
    );
  }

  /**
   * ENG-204 (ADR-018, caso 2): los turnos a reprogramar cuyo plazo venció se
   * reembolsan al 100 %, y se retoman los reembolsos totales que quedaron a
   * medias. Idempotente: un turno ya resuelto no vuelve a entrar.
   */
  @Post('resolve-reprogram-deadlines')
  @HttpCode(HttpStatus.OK)
  resolveReprogramDeadlines(): Promise<ReprogramSweepSummary | SkippedRun> {
    return this.runner.run('resolve-reprogram-deadlines', () =>
      this.professionalCancellation.resolveReprogramDeadlines(),
    );
  }

  /**
   * ENG-205: retoma los reembolsos PENDIENTE (consulta o reintenta) y da por
   * perdidos los que pasaron 48 h, con aviso. Idempotente.
   */
  @Post('retry-pending-refunds')
  @HttpCode(HttpStatus.OK)
  retryPendingRefunds(): Promise<RefundRetrySummary | SkippedRun> {
    return this.runner.run('retry-pending-refunds', () =>
      this.refunds.retryPending(),
    );
  }

  /**
   * ENG-209 (ADR-019, punto 3): renueva los tokens de MercadoPago de los
   * profesionales que vencen en los próximos 30 días. Los que MercadoPago ya no
   * acepta pasan a `REVOCADA`.
   */
  @Post('refresh-mercadopago-tokens')
  @HttpCode(HttpStatus.OK)
  refreshMercadoPagoTokens(): Promise<TokenRefreshSummary | SkippedRun> {
    return this.runner.run('refresh-mercadopago-tokens', () =>
      this.paymentAccounts.refreshExpiring(),
    );
  }

  /**
   * ENG-255 (ADR-019 §9): avisa por la campanita y por mail a los profesionales
   * validados sin cuenta de MercadoPago vinculada desde cuándo la van a
   * necesitar (`PAYMENTS_SPLIT_STARTS_AT`). Sin esa fecha no hace nada.
   * Idempotente: un aviso por profesional y por fecha.
   */
  @Post('notify-split-activation')
  @HttpCode(HttpStatus.OK)
  notifySplitActivation(): Promise<SplitActivationSummary | SkippedRun> {
    return this.runner.run('notify-split-activation', () =>
      this.splitActivation.notifyUnlinkedProfessionals(),
    );
  }

  /**
   * ENG-249: consulta los receipts de Expo Push y borra los tokens de los
   * celulares dados de baja (`DeviceNotRegistered`). Idempotente: un ticket ya
   * resuelto deja de estar pendiente.
   */
  @Post('check-push-receipts')
  @HttpCode(HttpStatus.OK)
  checkPushReceipts(): Promise<ReceiptCheckSummary | SkippedRun> {
    return this.runner.run('check-push-receipts', () =>
      this.push.checkReceipts(),
    );
  }

  /**
   * ENG-254: compara con MercadoPago los pagos del día anterior (y los que
   * tienen el desglose incompleto o una diferencia abierta) y registra las
   * diferencias en `payment_reconciliation_issues`. Completa el desglose que
   * falta sin tocar el monto cobrado. Idempotente: una diferencia abierta no se
   * duplica.
   */
  @Post('reconcile-payments')
  @HttpCode(HttpStatus.OK)
  reconcilePayments(): Promise<ReconciliationSummary | SkippedRun> {
    return this.runner.run('reconcile-payments', () =>
      this.reconciliation.reconcile(),
    );
  }

  /**
   * ENG-214: encola las consultas grabadas que terminaron y, si hay trabajo
   * vencido (nuevo o un reintento), dispara el workflow del pipeline de IA en
   * GitHub Actions. Idempotente: una fila por consulta.
   */
  @Post('enqueue-ai-summaries')
  @HttpCode(HttpStatus.OK)
  enqueueAiSummaries(): Promise<QueueSweepSummary | SkippedRun> {
    return this.runner.run('enqueue-ai-summaries', () =>
      this.aiSummaries.sweep(),
    );
  }

  /**
   * ENG-214 (ADR-020 §7): descarta los borradores que nadie revisó en 30 días,
   * borra las transcripciones 30 días después de validar o descartar el
   * resumen, y el audio que quedó después de 72 h. También los borradores de
   * estudios en PDF que nadie terminó en 30 días (`studyDrafts`).
   */
  @Post('purge-ai-data')
  @HttpCode(HttpStatus.OK)
  purgeAiData(): Promise<
    (PurgeSummary & { studyDrafts: StudyDraftPurgeSummary }) | SkippedRun
  > {
    return this.runner.run('purge-ai-data', async () => ({
      ...(await this.aiSummaries.purge()),
      studyDrafts: await this.studyDrafts.purge(),
    }));
  }

  /**
   * ENG-189: cierra los turnos confirmados cuya sala ya cerró, según quién
   * entró. No toca los turnos a los que el profesional no entró.
   */
  @Post('close-finished-appointments')
  @HttpCode(HttpStatus.OK)
  closeFinishedAppointments(): Promise<
    { completed: number; noShow: number } | SkippedRun
  > {
    return this.runner.run('close-finished-appointments', async () => {
      const closed = await this.closing.closeFinished();
      return {
        completed: closed.filter((c) => c.status === 'COMPLETADO').length,
        noShow: closed.filter((c) => c.status === 'NO_ASISTIO').length,
      };
    });
  }

  /**
   * ENG-245 (ADR-021): vuelve a consultar en el REFEPS a los profesionales
   * validados, de a pocos y con pausa por la cuota de SISA. Marca "a revisar"
   * la matrícula que dejó de estar habilitada; nunca suspende. Sin credenciales
   * SISA no hace nada.
   */
  @Post('recheck-validated-licenses')
  @HttpCode(HttpStatus.OK)
  recheckValidatedLicenses(): Promise<LicenseRecheckSummary | SkippedRun> {
    return this.runner.run('recheck-validated-licenses', () =>
      this.licenseRecheck.recheckDue(),
    );
  }
}
