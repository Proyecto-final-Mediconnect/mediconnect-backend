import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LICENSE_JURISDICTIONS } from '../../professionals/license-jurisdiction';
import {
  LicenseCheckService,
  type LicenseRegistryCheck,
} from './license-check.service';
import { LicenseRegistry } from './license-registry';

/** La marca "Matrícula a revisar" en `audit_logs`. */
export const LICENSE_REVIEW_FLAGGED = 'LICENSE_REVIEW_FLAGGED';
/** El administrador la revisó y la dejó como estaba. */
export const LICENSE_REVIEW_DISMISSED = 'LICENSE_REVIEW_DISMISSED';

/** Cada cuánto se vuelve a consultar a un mismo profesional. */
export const RECHECK_EVERY_DAYS = 7;
/**
 * Consultas por corrida. El job corre cada hora: alcanza para ~800
 * profesionales por semana, y cada corrida termina antes del minuto que espera
 * `pg_cron`.
 */
export const RECHECK_BATCH = 5;
/** Pausa entre consultas, por la cuota de SISA (ADR-021). */
export const RECHECK_PAUSE_MS = 2_000;
/** Si se pasa de esto, deja el resto para la próxima corrida. */
export const RECHECK_BUDGET_MS = 40_000;
/** Validados que se miran por corrida para elegir a quién le toca. */
const CANDIDATES_LIMIT = 1_000;

export interface LicenseRecheckSummary {
  /** `true` sin credenciales SISA: no consulta nada. */
  skipped: boolean;
  checked: number;
  flagged: number;
  /** SISA no respondió: se vuelve a intentar en una semana, sin marcar nada. */
  unavailable: number;
}

export interface LicenseReviewItem {
  id: string;
  firstName: string;
  lastName: string;
  licenseNumber: string;
  licenseJurisdiction: string | null;
  /** ISO-8601: cuándo se marcó. */
  flaggedAt: string;
  check: Pick<LicenseRegistryCheck, 'outcome' | 'mismatches'>;
}

/**
 * Vuelve a consultar en el REFEPS las matrículas ya validadas (ENG-245,
 * ADR-021): una matrícula se puede dar de baja después de validarla.
 *
 * **Nunca suspende solo.** Suspender cancela turnos y devuelve pagos (ENG-241);
 * un dato desactualizado de SISA no puede disparar eso. Lo que hace es marcar la
 * matrícula "a revisar", y el administrador decide.
 *
 * Qué marca, para no generar avisos falsos:
 * - La matrícula está, con el mismo número y jurisdicción, y no figura como
 *   habilitada.
 * - Cualquier otra diferencia (o que ya no figure), solo si la consulta anterior
 *   coincidía: es un cambio, no una jurisdicción que nunca informó.
 * - Si SISA no responde, nada.
 */
@Injectable()
export class LicenseRecheckService {
  private readonly logger = new Logger(LicenseRecheckService.name);
  /** Reemplazable en los tests. */
  sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: LicenseRegistry,
    private readonly checks: LicenseCheckService,
  ) {}

  async recheckDue(
    now: () => Date = () => new Date(),
  ): Promise<LicenseRecheckSummary> {
    const summary: LicenseRecheckSummary = {
      skipped: false,
      checked: 0,
      flagged: 0,
      unavailable: 0,
    };
    if (!this.registry.enabled) return { ...summary, skipped: true };

    const started = now().getTime();
    for (const { id, previous } of await this.due(now())) {
      if (summary.checked > 0) {
        if (now().getTime() - started > RECHECK_BUDGET_MS) break;
        await this.sleep(RECHECK_PAUSE_MS);
      }
      const at = now();
      const result = await this.checks.check(id, null, at);
      summary.checked++;

      if (result.outcome === 'NO_DISPONIBLE') {
        summary.unavailable++;
        continue;
      }
      if (shouldFlag(result, previous)) {
        await this.prisma.auditLog.create({
          data: {
            actor_id: null,
            action: LICENSE_REVIEW_FLAGGED,
            resource_type: 'professionals',
            resource_id: id,
            metadata: {
              outcome: result.outcome,
              mismatches: result.mismatches,
            },
            created_at: at,
          },
        });
        summary.flagged++;
        this.logger.warn(`Matrícula a revisar: ${id} (${result.outcome}).`);
      }
    }
    return summary;
  }

  /**
   * Los validados con DNI a los que les toca: nunca consultados primero, después
   * los de consulta más vieja.
   */
  private async due(
    now: Date,
  ): Promise<{ id: string; previous: LicenseRegistryCheck | null }[]> {
    const professionals = await this.prisma.professional.findMany({
      where: {
        status: 'VALIDADO',
        dni: { not: null },
        profile: { deleted_at: null },
      },
      select: { profile_id: true },
      orderBy: { profile_id: 'asc' },
      take: CANDIDATES_LIMIT,
    });
    const ids = professionals.map((p) => p.profile_id);
    const latest = await this.checks.latest(ids);
    const threshold = now.getTime() - RECHECK_EVERY_DAYS * 24 * 60 * 60_000;

    return ids
      .map((id) => ({ id, previous: latest.get(id) ?? null }))
      .filter(
        ({ previous }) => !previous || Date.parse(previous.at) <= threshold,
      )
      .sort(
        (a, b) =>
          (a.previous ? Date.parse(a.previous.at) : 0) -
          (b.previous ? Date.parse(b.previous.at) : 0),
      )
      .slice(0, RECHECK_BATCH);
  }

  /**
   * Las matrículas marcadas que nadie resolvió: siguen validadas, y después de
   * la marca no hubo una consulta que coincida ni un "ya lo revisé".
   */
  async pendingReviews(): Promise<LicenseReviewItem[]> {
    const flags = await this.prisma.auditLog.findMany({
      where: { resource_type: 'professionals', action: LICENSE_REVIEW_FLAGGED },
      select: { resource_id: true, created_at: true, metadata: true },
      orderBy: { created_at: 'desc' },
      take: 500,
    });
    const latestFlag = new Map<string, { at: Date; metadata: unknown }>();
    for (const flag of flags) {
      if (flag.resource_id && !latestFlag.has(flag.resource_id)) {
        latestFlag.set(flag.resource_id, {
          at: flag.created_at,
          metadata: flag.metadata,
        });
      }
    }
    const ids = [...latestFlag.keys()];
    if (ids.length === 0) return [];

    const [resolutions, professionals] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          resource_type: 'professionals',
          resource_id: { in: ids },
          OR: [
            { action: LICENSE_REVIEW_DISMISSED },
            {
              action: 'LICENSE_REGISTRY_CHECK',
              metadata: { path: ['outcome'], equals: 'COINCIDE' },
            },
          ],
        },
        select: { resource_id: true, created_at: true },
      }),
      this.prisma.professional.findMany({
        where: {
          profile_id: { in: ids },
          status: 'VALIDADO',
          profile: { deleted_at: null },
        },
        select: {
          profile_id: true,
          first_name: true,
          last_name: true,
          license_number: true,
          license_jurisdiction: true,
        },
      }),
    ]);

    const resolvedAt = new Map<string, number>();
    for (const r of resolutions) {
      if (!r.resource_id) continue;
      const at = r.created_at.getTime();
      if (at > (resolvedAt.get(r.resource_id) ?? 0))
        resolvedAt.set(r.resource_id, at);
    }

    return professionals
      .map((p): LicenseReviewItem | null => {
        const flag = latestFlag.get(p.profile_id)!;
        if ((resolvedAt.get(p.profile_id) ?? 0) >= flag.at.getTime())
          return null;
        const m = (flag.metadata ?? {}) as Record<string, unknown>;
        return {
          id: p.profile_id,
          firstName: p.first_name,
          lastName: p.last_name,
          licenseNumber: p.license_number,
          licenseJurisdiction:
            p.license_jurisdiction &&
            p.license_jurisdiction in LICENSE_JURISDICTIONS
              ? p.license_jurisdiction
              : null,
          flaggedAt: flag.at.toISOString(),
          check: {
            outcome:
              (m.outcome as LicenseReviewItem['check']['outcome']) ??
              'NO_COINCIDE',
            mismatches: Array.isArray(m.mismatches)
              ? (m.mismatches as LicenseReviewItem['check']['mismatches'])
              : [],
          },
        };
      })
      .filter((item): item is LicenseReviewItem => item !== null)
      .sort((a, b) => b.flaggedAt.localeCompare(a.flaggedAt));
  }

  /** "Ya lo revisé": el administrador la deja validada. Queda auditado. */
  async dismiss(
    professionalId: string,
    adminId: string,
    now: Date = new Date(),
  ): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actor_id: adminId,
        action: LICENSE_REVIEW_DISMISSED,
        resource_type: 'professionals',
        resource_id: professionalId,
        created_at: now,
      },
    });
  }
}

export function shouldFlag(
  result: Pick<LicenseRegistryCheck, 'outcome' | 'mismatches'>,
  previous: Pick<LicenseRegistryCheck, 'outcome'> | null,
): boolean {
  if (result.outcome === 'COINCIDE' || result.outcome === 'NO_DISPONIBLE') {
    return false;
  }
  // Misma matrícula y jurisdicción, pero ya no habilitada: es la baja que se busca.
  if (
    result.outcome === 'NO_COINCIDE' &&
    result.mismatches.includes('NO_HABILITADA')
  ) {
    return true;
  }
  return previous?.outcome === 'COINCIDE';
}
