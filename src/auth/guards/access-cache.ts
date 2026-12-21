import type { user_role } from '../../../generated/prisma/client';

/**
 * Caché corto de lo que los guards leen en cada request (ENG-298): el rol de
 * `RolesGuard` y la aceptación legal de `LegalAcceptedGuard`. La base está en
 * São Paulo y el backend en Render: cada consulta es una ida y vuelta de
 * ~0,15 s, y un request con sesión hacía dos antes de llegar al handler.
 *
 * Es por proceso (en memoria), como el de `mfa-status-cache`:
 * - El rol y la baja de la cuenta duran `ROLE_TTL_MS`. El rol no cambia desde la
 *   app; la baja invalida la entrada (`invalidateAccessCache`), así que el
 *   único desfase posible es con otra instancia, y dura como mucho 30 s.
 * - La aceptación legal se guarda **solo cuando ya aceptó**: es un hecho que no
 *   vuelve atrás para esa versión. Quien no aceptó se consulta siempre, así
 *   puede aceptar y seguir sin esperar a que venza nada.
 */
const ROLE_TTL_MS = 30_000;
const LEGAL_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 10_000;

interface Entry<T> {
  value: T;
  expires: number;
}

export interface CachedProfileRole {
  role: user_role;
  deleted_at: Date | null;
}

const roles = new Map<string, Entry<CachedProfileRole>>();
const legal = new Map<string, Entry<true>>();

function get<T>(map: Map<string, Entry<T>>, key: string): T | undefined {
  const hit = map.get(key);
  if (!hit) return undefined;
  if (hit.expires < Date.now()) {
    map.delete(key);
    return undefined;
  }
  return hit.value;
}

function set<T>(
  map: Map<string, Entry<T>>,
  key: string,
  value: T,
  ttl: number,
): void {
  if (map.size >= MAX_ENTRIES) map.clear();
  map.set(key, { value, expires: Date.now() + ttl });
}

export function getCachedProfileRole(
  userId: string,
): CachedProfileRole | undefined {
  return get(roles, userId);
}

export function setCachedProfileRole(
  userId: string,
  profile: CachedProfileRole,
): void {
  set(roles, userId, profile, ROLE_TTL_MS);
}

export function hasCachedLegalAcceptance(
  userId: string,
  version: string,
): boolean {
  return get(legal, `${userId}:${version}`) === true;
}

export function setCachedLegalAcceptance(
  userId: string,
  version: string,
): void {
  set(legal, `${userId}:${version}`, true, LEGAL_TTL_MS);
}

/** Al dar de baja una cuenta: que el próximo request lea la base. */
export function invalidateAccessCache(userId: string): void {
  roles.delete(userId);
  for (const key of legal.keys()) {
    if (key.startsWith(`${userId}:`)) legal.delete(key);
  }
}

export function clearAccessCache(): void {
  roles.clear();
  legal.clear();
}
