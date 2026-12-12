#!/usr/bin/env bash
# Regenera `src/supabase/database.types.ts` (ENG-248) a partir de una base con
# todas las migraciones aplicadas. Correrlo después de cada migración y
# commitear el archivo: el workflow "Migraciones" falla si quedó viejo.
#
# Uso: SUPABASE_TYPES_DB_URL=postgresql://... pnpm supabase:types
# Sin la variable usa la base local de docker-compose (la de los tests de
# integración, después de `pnpm test:integration`). Alternativa sin base local:
# bajar el artefacto `database-types` de la corrida del workflow en el PR.
set -euo pipefail

DB_URL="${SUPABASE_TYPES_DB_URL:-postgresql://mediconnect:mediconnect@localhost:5433/mediconnect_test?sslmode=disable}"
OUT=src/supabase/database.types.ts

# Igual que en CI: el CLI puede escribir avisos antes del código.
# Versión del CLI: la misma que `supabase/setup-cli` en
# `.github/workflows/migrations.yml`. Si se cambia, cambiarla en los dos.
pnpm dlx supabase@3.5.0 gen types typescript --schema public --remote="$DB_URL" \
  | sed -n '/^export /,$p' > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"
pnpm exec prettier --write "$OUT" > /dev/null
echo "Listo: $OUT"
