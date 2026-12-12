import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  LICENSE_JURISDICTION_CODES,
  type LicenseJurisdiction,
} from '../../professionals/license-jurisdiction';
import {
  LicenseRegistry,
  unavailable,
  type LicenseCheckResult,
} from './license-registry';

/** La acción en `audit_logs`. Solo el resumen: nunca la respuesta de SISA. */
export const LICENSE_REGISTRY_CHECK = 'LICENSE_REGISTRY_CHECK';

/**
 * Tope de consultas disparadas por registros en 24 h. El registro no exige
 * confirmar el email: sin tope, alguien podría gastar con DNIs inventados la
 * cuota de SISA (no publicada) que también usan el botón y el job semanal. Los
 * que quedan afuera aparecen en la cola sin consulta y el administrador puede
 * pedirla con "Consultar de nuevo".
 */
export const REGISTRATION_CHECKS_PER_DAY = 50;

/** Quién disparó la consulta. Va en la auditoría para poder contar. */
export type LicenseCheckTrigger = 'REGISTRO' | 'ADMIN' | 'JOB';

export interface LicenseRegistryCheck extends LicenseCheckResult {
  /** ISO-8601. */
  at: string;
}

/**
 * Consulta la matrícula de un profesional en el registro oficial y deja el
 * resultado en `audit_logs` (ENG-244, ADR-021).
 *
 * No cambia el estado del profesional: la decisión sigue siendo del
 * administrador (`PATCH /admin/professionals/:id/license`).
 */
@Injectable()
export class LicenseCheckService {
  private readonly logger = new Logger(LicenseCheckService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: LicenseRegistry,
  ) {}

  /**
   * `actorId`: el administrador que pidió "Consultar de nuevo", o `null` si la
   * disparó el registro o el job.
   */
  async check(
    professionalId: string,
    actorId: string | null,
    now: Date = new Date(),
    trigger: LicenseCheckTrigger = actorId ? 'ADMIN' : 'JOB',
  ): Promise<LicenseRegistryCheck> {
    const professional = await this.prisma.professional.findUnique({
      where: { profile_id: professionalId },
      select: {
        dni: true,
        last_name: true,
        license_number: true,
        license_jurisdiction: true,
      },
    });
    if (!professional) {
      throw new NotFoundException('No encontramos a ese profesional.');
    }

    const jurisdiction = (LICENSE_JURISDICTION_CODES as string[]).includes(
      professional.license_jurisdiction ?? '',
    )
      ? (professional.license_jurisdiction as LicenseJurisdiction)
      : null;

    const result = professional.dni
      ? await this.registry.check({
          dni: professional.dni,
          lastName: professional.last_name,
          licenseNumber: professional.license_number,
          jurisdiction,
        })
      : unavailable('SIN_DNI');

    await this.prisma.auditLog.create({
      data: {
        actor_id: actorId,
        action: LICENSE_REGISTRY_CHECK,
        resource_type: 'professionals',
        resource_id: professionalId,
        metadata: {
          source: this.registry.source,
          trigger,
          outcome: result.outcome,
          mismatches: result.mismatches,
          reason: result.reason,
        },
        created_at: now,
      },
    });
    return { ...result, at: now.toISOString() };
  }

  /**
   * Para el registro: en segundo plano y sin lanzar. Que SISA no responda (o que
   * falle la auditoría) no puede frenar ni hacer fallar un registro.
   */
  checkInBackground(professionalId: string, now: Date = new Date()): void {
    void this.checkAfterRegistration(professionalId, now).catch(
      (error: unknown) => {
        this.logger.warn(
          `No se pudo consultar la matrícula de ${professionalId} (${(error as Error)?.name}).`,
        );
      },
    );
  }

  private async checkAfterRegistration(
    professionalId: string,
    now: Date,
  ): Promise<void> {
    const since = new Date(now.getTime() - 24 * 60 * 60_000);
    const recent = await this.prisma.auditLog.count({
      where: {
        action: LICENSE_REGISTRY_CHECK,
        resource_type: 'professionals',
        created_at: { gte: since },
        metadata: { path: ['trigger'], equals: 'REGISTRO' },
      },
    });
    if (recent >= REGISTRATION_CHECKS_PER_DAY) {
      this.logger.warn(
        `Tope diario de consultas al REFEPS por registro: ${professionalId} queda para "Consultar de nuevo".`,
      );
      return;
    }
    await this.check(professionalId, null, now, 'REGISTRO');
  }

  /** El último resultado de cada profesional, para la cola. */
  async latest(
    professionalIds: string[],
  ): Promise<Map<string, LicenseRegistryCheck>> {
    const checks = new Map<string, LicenseRegistryCheck>();
    if (professionalIds.length === 0) return checks;

    // Solo la última por profesional (DISTINCT ON, por el índice de
    // `audit_logs`): el historial crece cada semana con el job (ENG-245).
    const logs = await this.prisma.$queryRaw<
      { resource_id: string; created_at: Date; metadata: unknown }[]
    >`
      select distinct on (l.resource_id) l.resource_id, l.created_at, l.metadata
        from public.audit_logs l
       where l.resource_type = 'professionals'
         and l.action = ${LICENSE_REGISTRY_CHECK}
         and l.resource_id = any(${professionalIds}::uuid[])
       order by l.resource_id, l.created_at desc, l.id desc`;
    for (const log of logs) {
      const check = fromMetadata(log.metadata, log.created_at);
      if (check) checks.set(log.resource_id, check);
    }
    return checks;
  }
}

const OUTCOMES = new Set([
  'COINCIDE',
  'NO_COINCIDE',
  'NO_FIGURA',
  'NO_DISPONIBLE',
]);

function fromMetadata(
  metadata: unknown,
  at: Date,
): LicenseRegistryCheck | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const m = metadata as Record<string, unknown>;
  if (typeof m.outcome !== 'string' || !OUTCOMES.has(m.outcome)) return null;
  return {
    outcome: m.outcome as LicenseCheckResult['outcome'],
    mismatches: Array.isArray(m.mismatches)
      ? (m.mismatches.filter(
          (x) => typeof x === 'string',
        ) as LicenseCheckResult['mismatches'])
      : [],
    reason:
      typeof m.reason === 'string'
        ? (m.reason as LicenseCheckResult['reason'])
        : null,
    at: at.toISOString(),
  };
}
