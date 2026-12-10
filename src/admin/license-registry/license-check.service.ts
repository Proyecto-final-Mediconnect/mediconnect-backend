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
   * disparó el registro.
   */
  async check(
    professionalId: string,
    actorId: string | null,
    now: Date = new Date(),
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
  checkInBackground(professionalId: string): void {
    void this.check(professionalId, null).catch((error: unknown) => {
      this.logger.warn(
        `No se pudo consultar la matrícula de ${professionalId} (${(error as Error)?.name}).`,
      );
    });
  }

  /** El último resultado de cada profesional, para la cola. */
  async latest(
    professionalIds: string[],
  ): Promise<Map<string, LicenseRegistryCheck>> {
    const checks = new Map<string, LicenseRegistryCheck>();
    if (professionalIds.length === 0) return checks;

    const logs = await this.prisma.auditLog.findMany({
      where: {
        resource_type: 'professionals',
        resource_id: { in: professionalIds },
        action: LICENSE_REGISTRY_CHECK,
      },
      select: { resource_id: true, created_at: true, metadata: true },
      orderBy: { created_at: 'desc' },
    });
    for (const log of logs) {
      if (!log.resource_id || checks.has(log.resource_id)) continue;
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
