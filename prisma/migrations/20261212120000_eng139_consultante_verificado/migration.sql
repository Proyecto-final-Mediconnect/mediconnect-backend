-- ENG-139: si el acceso de emergencia lo abrió un profesional con matrícula validada.
-- Antes se derivaba de `consultant_profile_id IS NOT NULL`, pero esa FK es
-- ON DELETE SET NULL: si el profesional borraba su cuenta, el historial del
-- paciente y su export pasaban a decir "declarada, sin verificar". Es aditiva:
-- la tabla ya tiene RLS y revoke desde su creación.
ALTER TABLE "medipass_sessions"
  ADD COLUMN IF NOT EXISTS "consultant_verified" BOOLEAN NOT NULL DEFAULT false;

-- Los accesos que ya entraron con cuenta (solo pudieron hacerlo por la ruta verificada).
UPDATE "medipass_sessions"
SET "consultant_verified" = true
WHERE "consultant_profile_id" IS NOT NULL
  AND "consultant_verified" = false;
