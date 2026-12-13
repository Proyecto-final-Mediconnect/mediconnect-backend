-- ENG-249 — Tickets de Expo Push cuyo receipt todavía no se consultó.
--
-- Al mandar un push, Expo devuelve un ticket por dispositivo. Un ticket `ok`
-- solo dice que Expo lo aceptó: si el celular desinstaló la app,
-- `DeviceNotRegistered` puede llegar recién en el receipt, que se consulta
-- minutos después con el id del ticket. Esta tabla guarda ese id con su token
-- hasta que el job `check-push-receipts` lo consulte (o hasta 24 h, cuando Expo
-- ya no lo tiene).
--
-- Aditiva: una tabla nueva y vacía, y una columna con default en
-- `push_tokens`. El token se guarda como texto, sin FK, porque el token puede
-- borrarse antes de que se consulte su receipt y eso no tiene que bloquear nada.
CREATE TABLE "push_receipts_pending" (
    "ticket_id"  TEXT NOT NULL,
    "token"      TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

    CONSTRAINT "push_receipts_pending_pkey" PRIMARY KEY ("ticket_id")
);

-- El job busca los más viejos primero y purga los de más de 24 h.
CREATE INDEX "push_receipts_pending_created_at_idx"
  ON "push_receipts_pending" ("created_at");

-- Mismo patrón que `push_tokens` (ENG-71): el token permite mandarle avisos a
-- ese celular, así que no se expone por PostgREST. Solo la usa el backend por
-- Prisma. REVOKE como defensa en profundidad y RLS activa sin políticas.
-- Guardado por existencia de rol, por el Postgres pelado de CI.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.push_receipts_pending FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.push_receipts_pending FROM authenticated;
  END IF;
END $$;

ALTER TABLE public.push_receipts_pending ENABLE ROW LEVEL SECURITY;

-- Último registro de cada token. El job solo borra un token por
-- `DeviceNotRegistered` si no se volvió a registrar después del envío de ese
-- ticket. Los existentes toman la fecha de la migración: todavía no hay
-- tickets pendientes anteriores.
ALTER TABLE "push_tokens"
  ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();
