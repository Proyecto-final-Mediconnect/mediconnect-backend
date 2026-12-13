import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LICENSE_JURISDICTIONS } from '../../professionals/license-jurisdiction';
import {
  LICENSE_REGISTRY_CHECK,
  LicenseCheckService,
  type LicenseRegistryCheck,
} from './license-check.service';
import { LicenseRegistry, type LicenseMismatch } from './license-registry';

/** La marca "Matrícula a revisar" en `audit_logs`. */
export const LICENSE_REVIEW_FLAGGED = 'LICENSE_REVIEW_FLAGGED';
/** El administrador la revisó y la dejó como estaba. */
export const LICENSE_REVIEW_DISMISSED = 'LICENSE_REVIEW_DISMISSED';

/** Cada cuánto se vuelve a consultar a un mismo profesional. */
export const RECHECK_EVERY_DAYS = 7;
/**
 * Consultas por corrida. El job corre cada hora: alcanza para ~840
 * profesionales por semana, y cada corrida termina antes del minuto que espera
 * `pg_cron`.
 */
export const RECHECK_BATCH = 5;
/** Pausa entre consultas, por la cuota de SISA (ADR-021). */
export const RECHECK_PAUSE_MS = 2_000;
/** Si se pasa de esto, deja el resto para la próxima corrida. */
export const RECHECK_BUDGET_MS = 40_000;

/**
 * Consultas que no cuentan como hechas: el problema es nuestro (sin cuenta,
 * clave mal, sin cuota), no del profesional. Se le vuelve a consultar en la
 * próxima corrida en lugar de esperar una semana.
 */
const NOT_COUNTED_REASONS = ['SIN_CREDENCIALES', 'AUTENTICACION', 'CUOTA'];
/** Con estas, seguir consultando solo gasta cuota: la corrida se corta. */
const ABORT_REASONS = new Set(['AUTENTICACION', 'CUOTA']);

/**
 * SISA rechazó la consulta por la cuenta (clave o cuota). Hace que el job
 * termine en `ERROR` y llegue a Sentry, en vez de quedar en OK sin verificar a
 * nadie.
 */
export class SisaRejectedError extends Error {
  constructor(reason: string) {
    super(`SISA rechazó la consulta (${reason}): se corta la corrida.`);
    this.name = 'SisaRejectedError';
  }
}

export interface LicenseRecheckSummary {
  /** `true` sin credenciales SISA: no consulta nada. */
  skipped: boolean;
  checked: number;
  flagged: number;
  /** SISA no respondió: se vuelve a intentar en una semana, sin marcar nada. */
  unavailable: number;
  /** Fallaron por un error nuestro (base, carrera): siguen en la próxima. */
  failed: number;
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
 * Qué marca, para no generar avisos falsos (`reviewSignature`):
 * - La matrícula figura como no habilitada, con un estado que se sabe leer como
 *   negativo (`NO_HABILITADA`). Un estado desconocido nunca cuenta.
 * - Cualquier otra diferencia, o que ya no figure, solo si alguna vez coincidió:
 *   es un cambio, no una jurisdicción que nunca informó.
 * - Una sola vez por diferencia: si ya se marcó lo mismo (esté pendiente o el
 *   administrador haya dicho "Ya lo revisé"), no se vuelve a marcar hasta que
 *   una consulta coincida.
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
      failed: 0,
    };
    if (!this.registry.enabled) return { ...summary, skipped: true };

    const started = now().getTime();
    const due = await this.due(now());
    for (const [index, id] of due.entries()) {
      if (index > 0) {
        if (now().getTime() - started > RECHECK_BUDGET_MS) break;
        await this.sleep(RECHECK_PAUSE_MS);
      }
      const at = now();

      let result: LicenseRegistryCheck;
      try {
        result = await this.checks.check(id, null, at);
      } catch (error) {
        // Uno que falla (se borró entre medio, un error de base) no frena al resto.
        summary.failed++;
        this.logger.warn(
          `No se pudo reverificar ${id} (${(error as Error)?.name}).`,
        );
        continue;
      }
      summary.checked++;

      if (result.outcome === 'NO_DISPONIBLE') {
        summary.unavailable++;
        if (result.reason && ABORT_REASONS.has(result.reason)) {
          throw new SisaRejectedError(result.reason);
        }
        continue;
      }

      try {
        if (await this.flagIfNew(id, result, at)) summary.flagged++;
      } catch (error) {
        // La consulta ya quedó auditada, pero sin marca: como la marca se busca
        // por diferencia y no por la consulta anterior, la próxima la vuelve a
        // intentar.
        summary.failed++;
        this.logger.warn(
          `No se pudo marcar ${id} para revisar (${(error as Error)?.name}).`,
        );
      }
    }
    return summary;
  }

  /** Marca la matrícula si la diferencia es nueva. Devuelve si marcó. */
  private async flagIfNew(
    id: string,
    result: Pick<LicenseRegistryCheck, 'outcome' | 'mismatches'>,
    at: Date,
  ): Promise<boolean> {
    const signature = reviewSignature(result);
    if (!signature) return false;

    const lastMatch = await this.prisma.auditLog.findFirst({
      where: {
        resource_type: 'professionals',
        resource_id: id,
        action: LICENSE_REGISTRY_CHECK,
        metadata: { path: ['outcome'], equals: 'COINCIDE' },
      },
      select: { created_at: true },
      orderBy: { created_at: 'desc' },
    });
    // Sin una coincidencia previa, solo una baja explícita es un cambio.
    if (!lastMatch && !result.mismatches.includes('NO_HABILITADA')) {
      return false;
    }

    const flags = await this.prisma.auditLog.findMany({
      where: {
        resource_type: 'professionals',
        resource_id: id,
        action: LICENSE_REVIEW_FLAGGED,
        ...(lastMatch ? { created_at: { gt: lastMatch.created_at } } : {}),
      },
      select: { metadata: true },
    });
    if (flags.some((f) => signatureOfMetadata(f.metadata) === signature)) {
      return false;
    }

    await this.prisma.auditLog.create({
      data: {
        actor_id: null,
        action: LICENSE_REVIEW_FLAGGED,
        resource_type: 'professionals',
        resource_id: id,
        metadata: {
          outcome: result.outcome,
          mismatches: result.mismatches,
          signature,
        },
        created_at: at,
      },
    });
    this.logger.warn(`Matrícula a revisar: ${id} (${signature}).`);
    return true;
  }

  /**
   * Los validados con DNI a los que les toca: nunca consultados primero,
   * después los de consulta más vieja. Lo ordena la base, sobre todos los
   * validados (sin tope previo).
   */
  private async due(now: Date): Promise<string[]> {
    const threshold = new Date(
      now.getTime() - RECHECK_EVERY_DAYS * 24 * 60 * 60_000,
    );
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      select p.profile_id as id
        from public.professionals p
        join public.profiles pr on pr.id = p.profile_id
        left join lateral (
          select l.created_at
            from public.audit_logs l
           where l.resource_id = p.profile_id
             and l.action = ${LICENSE_REGISTRY_CHECK}
             and l.resource_type = 'professionals'
             and coalesce(l.metadata ->> 'reason', '') <> all(${NOT_COUNTED_REASONS}::text[])
           order by l.created_at desc
           limit 1
        ) last on true
       where p.status = 'VALIDADO'
         and p.dni is not null
         and pr.deleted_at is null
         and (last.created_at is null or last.created_at <= ${threshold})
       order by last.created_at asc nulls first, p.profile_id
       limit ${RECHECK_BATCH}`;
    return rows.map((r) => r.id);
  }

  /**
   * Las matrículas marcadas que nadie resolvió: siguen validadas, y después de
   * la última marca no hubo una consulta que coincida ni un "Ya lo revisé".
   */
  async pendingReviews(): Promise<LicenseReviewItem[]> {
    // La última marca de cada profesional, sin tope: ninguna se cae de la lista.
    const flags = await this.prisma.$queryRaw<
      { resource_id: string; created_at: Date; metadata: unknown }[]
    >`
      select distinct on (l.resource_id) l.resource_id, l.created_at, l.metadata
        from public.audit_logs l
       where l.action = ${LICENSE_REVIEW_FLAGGED}
         and l.resource_type = 'professionals'
         and l.resource_id is not null
       order by l.resource_id, l.created_at desc, l.id desc`;
    if (flags.length === 0) return [];
    const ids = flags.map((f) => f.resource_id);

    const [resolutions, professionals] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          resource_type: 'professionals',
          resource_id: { in: ids },
          OR: [
            { action: LICENSE_REVIEW_DISMISSED },
            {
              action: LICENSE_REGISTRY_CHECK,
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
      if (at > (resolvedAt.get(r.resource_id) ?? 0)) {
        resolvedAt.set(r.resource_id, at);
      }
    }
    const flagOf = new Map(flags.map((f) => [f.resource_id, f]));

    return professionals
      .map((p): LicenseReviewItem | null => {
        const flag = flagOf.get(p.profile_id);
        if (!flag) return null;
        if ((resolvedAt.get(p.profile_id) ?? 0) >= flag.created_at.getTime()) {
          return null;
        }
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
          flaggedAt: flag.created_at.toISOString(),
          check: {
            outcome: m.outcome === 'NO_FIGURA' ? 'NO_FIGURA' : 'NO_COINCIDE',
            mismatches: Array.isArray(m.mismatches)
              ? (m.mismatches as LicenseMismatch[])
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
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: { profile: { select: { deleted_at: true } } },
    });
    if (!professional || professional.profile.deleted_at) {
      throw new NotFoundException('No encontramos a ese profesional.');
    }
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

/**
 * Qué diferencia hay para revisar, como texto comparable entre semanas, o
 * `null` si no hay nada. `ESTADO_DESCONOCIDO` no cuenta: un formato no previsto
 * de SISA no puede marcar a todos los validados.
 */
export function reviewSignature(
  result: Pick<LicenseRegistryCheck, 'outcome' | 'mismatches'>,
): string | null {
  if (result.outcome === 'NO_FIGURA') return 'NO_FIGURA';
  if (result.outcome !== 'NO_COINCIDE') return null;
  const relevant = result.mismatches
    .filter((m) => m !== 'ESTADO_DESCONOCIDO')
    .sort();
  return relevant.length > 0 ? `NO_COINCIDE:${relevant.join(',')}` : null;
}

/** La firma de una marca guardada (las primeras no la tenían: se recalcula). */
function signatureOfMetadata(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const m = metadata as Record<string, unknown>;
  if (typeof m.signature === 'string') return m.signature;
  if (m.outcome !== 'NO_FIGURA' && m.outcome !== 'NO_COINCIDE') return null;
  return reviewSignature({
    outcome: m.outcome,
    mismatches: Array.isArray(m.mismatches)
      ? (m.mismatches as LicenseMismatch[])
      : [],
  });
}
