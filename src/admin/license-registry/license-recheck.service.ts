import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { PrismaService } from '../../prisma/prisma.service';
import { LICENSE_JURISDICTIONS } from '../../professionals/license-jurisdiction';
import {
  LICENSE_REGISTRY_CHECK,
  LicenseCheckService,
  type LicenseRegistryCheck,
} from './license-check.service';
import {
  LicenseRegistry,
  type LicenseCheckResult,
  type LicenseUnavailableReason,
} from './license-registry';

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
/**
 * La falla es de la cuenta y no del profesional: se corta la corrida y esa
 * consulta no cuenta como hecha, para no postergar una semana a nadie.
 */
const ACCOUNT_FAILURES: LicenseUnavailableReason[] = ['AUTENTICACION', 'CUOTA'];

export interface LicenseRecheckSummary {
  /** `true` sin credenciales SISA: no consulta nada. */
  skipped: boolean;
  checked: number;
  flagged: number;
  /** SISA no respondió: se vuelve a intentar en una semana, sin marcar nada. */
  unavailable: number;
  /** La consulta o la marca tiraron una excepción: el resto sigue. */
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
 * Qué marca, para no generar avisos falsos:
 * - La matrícula está, con el mismo número y jurisdicción, y no figura como
 *   habilitada.
 * - Cualquier otra diferencia (o que ya no figure), solo si alguna consulta
 *   anterior coincidió: es un cambio, no una jurisdicción que nunca informó.
 * - Un estado que no sabemos leer no cuenta como diferencia.
 * - Lo mismo que ya se marcó no se vuelve a marcar (esté pendiente o revisado)
 *   hasta que una consulta vuelva a coincidir.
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

  /**
   * Con `AUTENTICACION` o `CUOTA` corta y lanza, para que la corrida quede en
   * `ERROR`: seguir solo gastaría consultas sin verificar a nadie.
   */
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
    for (const [index, id] of (await this.due(now())).entries()) {
      if (index > 0) {
        if (now().getTime() - started > RECHECK_BUDGET_MS) break;
        await this.sleep(RECHECK_PAUSE_MS);
      }
      const at = now();
      try {
        const result = await this.checks.check(id, null, at);
        summary.checked++;

        if (result.reason && ACCOUNT_FAILURES.includes(result.reason)) {
          throw new LicenseAccountError(result.reason);
        }
        if (result.outcome === 'NO_DISPONIBLE') {
          summary.unavailable++;
          continue;
        }
        if (await this.flagIfNew(id, result, at)) summary.flagged++;
      } catch (error) {
        if (error instanceof LicenseAccountError) throw error;
        // Una sola falla (la base, o un profesional borrado en el medio) no
        // deja sin consultar al resto.
        summary.failed++;
        this.logger.error(
          `No se pudo reverificar la matrícula de ${id} (${(error as Error)?.name}).`,
        );
        Sentry.captureException(error, { tags: { feature: 'eng245' } });
      }
    }
    if (summary.failed > 0 && summary.checked === 0) {
      throw new Error(
        `No se pudo reverificar ninguna matrícula (${summary.failed} fallas).`,
      );
    }
    return summary;
  }

  /**
   * Los validados con DNI a los que les toca: nunca consultados primero, después
   * los de consulta más vieja. Se elige en la base para que entren todos, sin un
   * tope de candidatos que deje a algunos sin consultar nunca.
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
          select case
                   when l.metadata->>'reason' = any(${ACCOUNT_FAILURES}::text[])
                   then null
                   else l.created_at
                 end as checked_at
            from public.audit_logs l
           where l.resource_id = p.profile_id
             and l.action = ${LICENSE_REGISTRY_CHECK}
             and l.resource_type = 'professionals'
           order by l.created_at desc, l.id desc
           limit 1
        ) c on true
       where p.status = 'VALIDADO'
         and p.dni is not null
         and pr.deleted_at is null
         and (c.checked_at is null or c.checked_at <= ${threshold})
       order by c.checked_at asc nulls first, p.profile_id
       limit ${RECHECK_BATCH}`;
    return rows.map((row) => row.id);
  }

  /**
   * Marca "a revisar" si corresponde. Decide con la historia (la última
   * coincidencia y lo marcado desde entonces) y no con la consulta anterior: un
   * `NO_DISPONIBLE` en el medio no esconde el cambio, y si la marca no se pudo
   * escribir, se reintenta en la próxima consulta.
   */
  private async flagIfNew(
    id: string,
    result: LicenseCheckResult,
    at: Date,
  ): Promise<boolean> {
    if (result.outcome === 'COINCIDE') return false;

    const match = await this.prisma.auditLog.findFirst({
      where: {
        resource_type: 'professionals',
        resource_id: id,
        action: LICENSE_REGISTRY_CHECK,
        metadata: { path: ['outcome'], equals: 'COINCIDE' },
      },
      select: { created_at: true },
      orderBy: { created_at: 'desc' },
    });
    const flags = await this.prisma.auditLog.findMany({
      where: {
        resource_type: 'professionals',
        resource_id: id,
        action: LICENSE_REVIEW_FLAGGED,
        ...(match && { created_at: { gt: match.created_at } }),
      },
      select: { metadata: true },
    });
    const flagged = flags.map((f) => flagOf(f.metadata));
    if (!shouldFlag(result, { matched: match !== null, flagged })) return false;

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
    this.logger.warn(`Matrícula a revisar: ${id} (${result.outcome}).`);
    return true;
  }

  /**
   * Las matrículas marcadas que nadie resolvió: siguen validadas, y después de
   * la última marca no hubo una consulta que coincida ni un "ya lo revisé". Se
   * filtra en la base: un tope sobre las marcas escondería las más viejas.
   */
  async pendingReviews(): Promise<LicenseReviewItem[]> {
    const rows = await this.prisma.$queryRaw<PendingReviewRow[]>`
      select p.profile_id, p.first_name, p.last_name, p.license_number,
             p.license_jurisdiction, f.created_at, f.metadata
        from (
          select distinct on (l.resource_id)
                 l.resource_id, l.created_at, l.metadata
            from public.audit_logs l
           where l.action = ${LICENSE_REVIEW_FLAGGED}
             and l.resource_type = 'professionals'
           order by l.resource_id, l.created_at desc, l.id desc
        ) f
        join public.professionals p on p.profile_id = f.resource_id
        join public.profiles pr on pr.id = p.profile_id
       where p.status = 'VALIDADO'
         and pr.deleted_at is null
         and not exists (
           select 1
             from public.audit_logs r
            where r.resource_id = f.resource_id
              and r.resource_type = 'professionals'
              and r.created_at >= f.created_at
              and (
                r.action = ${LICENSE_REVIEW_DISMISSED}
                or (r.action = ${LICENSE_REGISTRY_CHECK}
                    and r.metadata->>'outcome' = 'COINCIDE')
              )
         )
       order by f.created_at desc`;

    return rows.map((row) => ({
      id: row.profile_id,
      firstName: row.first_name,
      lastName: row.last_name,
      licenseNumber: row.license_number,
      licenseJurisdiction:
        row.license_jurisdiction &&
        row.license_jurisdiction in LICENSE_JURISDICTIONS
          ? row.license_jurisdiction
          : null,
      flaggedAt: row.created_at.toISOString(),
      check: flagOf(row.metadata),
    }));
  }

  /** "Ya lo revisé": el administrador la deja validada. Queda auditado. */
  async dismiss(
    professionalId: string,
    adminId: string,
    now: Date = new Date(),
  ): Promise<void> {
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: { profile_id: true },
    });
    if (!professional) {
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

type Flag = LicenseReviewItem['check'];

interface PendingReviewRow {
  profile_id: string;
  first_name: string;
  last_name: string;
  license_number: string;
  license_jurisdiction: string | null;
  created_at: Date;
  metadata: unknown;
}

class LicenseAccountError extends Error {
  constructor(reason: LicenseUnavailableReason) {
    super(`El REFEPS no deja consultar (${reason}): se cortó la corrida.`);
    this.name = 'LicenseAccountError';
  }
}

function flagOf(metadata: unknown): Flag {
  const m = (metadata ?? {}) as Partial<Flag>;
  return {
    outcome: m.outcome ?? 'NO_COINCIDE',
    mismatches: Array.isArray(m.mismatches) ? m.mismatches : [],
  };
}

/** Las diferencias que cuentan: un estado que no sabemos leer no es un cambio. */
function known(mismatches: Flag['mismatches']): Flag['mismatches'] {
  return mismatches.filter((m) => m !== 'ESTADO_DESCONOCIDO').sort();
}

const signature = (flag: Flag) =>
  `${flag.outcome}:${known(flag.mismatches).join()}`;

export function shouldFlag(
  result: Flag,
  history: {
    /** Alguna consulta anterior coincidió. */
    matched: boolean;
    /** Lo ya marcado desde la última coincidencia. */
    flagged: Flag[];
  },
): boolean {
  if (result.outcome === 'COINCIDE' || result.outcome === 'NO_DISPONIBLE') {
    return false;
  }
  const changes = known(result.mismatches);
  if (result.outcome === 'NO_COINCIDE' && changes.length === 0) return false;
  if (history.flagged.some((f) => signature(f) === signature(result))) {
    return false;
  }
  // Misma matrícula y jurisdicción, pero ya no habilitada: es la baja que se
  // busca, haya coincidido antes o no.
  return changes.includes('NO_HABILITADA') || history.matched;
}
