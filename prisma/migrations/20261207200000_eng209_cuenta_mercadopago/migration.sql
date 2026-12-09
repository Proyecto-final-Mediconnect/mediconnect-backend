-- ENG-209 — Cuenta de MercadoPago del profesional, vinculada por OAuth (ADR-019, punto 3).
--
-- Solo agrega una tabla y un enum: no toca filas existentes. La columna vieja
-- `professionals.mercadopago_account_id` queda hasta que ENG-210 pase el cobro al
-- split (ADR-019, punto 9).
--
-- Los tokens van cifrados por la aplicación (AES-256-GCM, clave derivada de
-- `DATA_ENCRYPTION_KEYS`): la base nunca los tiene en claro.

-- CreateEnum
CREATE TYPE "payment_account_status" AS ENUM ('PENDIENTE', 'VINCULADA', 'REVOCADA', 'ERROR', 'DESVINCULADA');

-- CreateTable
CREATE TABLE "professional_payment_accounts" (
    "professional_id" UUID NOT NULL,
    "status" "payment_account_status" NOT NULL,
    "mp_user_id" VARCHAR(20),
    "access_token_enc" TEXT,
    "refresh_token_enc" TEXT,
    "public_key" VARCHAR(100),
    "live_mode" BOOLEAN,
    "token_expires_at" TIMESTAMPTZ(6),
    "linked_at" TIMESTAMPTZ(6),
    "last_refreshed_at" TIMESTAMPTZ(6),
    "last_error" VARCHAR(200),
    "oauth_state_hash" CHAR(64),
    "oauth_verifier_enc" TEXT,
    "oauth_return_to" VARCHAR(3),
    "oauth_started_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "professional_payment_accounts_pkey" PRIMARY KEY ("professional_id")
);

-- CreateIndex
CREATE INDEX "professional_payment_accounts_mp_user_id_idx" ON "professional_payment_accounts"("mp_user_id");

-- CreateIndex
CREATE INDEX "professional_payment_accounts_status_token_expires_at_idx" ON "professional_payment_accounts"("status", "token_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "professional_payment_accounts_oauth_state_hash_key" ON "professional_payment_accounts"("oauth_state_hash");

-- AddForeignKey
ALTER TABLE "professional_payment_accounts" ADD CONSTRAINT "professional_payment_accounts_professional_id_fkey" FOREIGN KEY ("professional_id") REFERENCES "professionals"("profile_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Nadie fuera del backend: ni `anon` ni `authenticated` (mismo patrón que
-- `patient_data_keys`, ENG-216). Guardado por existencia de rol para que un
-- Postgres sin los roles de Supabase (CI) no aborte la migración.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.professional_payment_accounts FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.professional_payment_accounts FROM authenticated;
  END IF;
END $$;

-- RLS activa y cero políticas: deny-by-default para todo rol que no sea el owner.
ALTER TABLE public.professional_payment_accounts ENABLE ROW LEVEL SECURITY;
