import { Prisma } from '../generated/prisma/client';

/** La fila que crea la migración de ENG-210, con los valores del ADR-019. */
export const PLATFORM_SETTINGS_ROW = {
  id: 1,
  commission_first_percent: new Prisma.Decimal(10),
  commission_followup_percent: new Prisma.Decimal(5),
  debt_recovery_cap_percent: new Prisma.Decimal(50),
  debt_delist_days: 30,
  updated_at: new Date('2026-12-07T12:00:00Z'),
};
