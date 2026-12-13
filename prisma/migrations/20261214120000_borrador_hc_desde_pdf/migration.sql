-- Borrador de historia clínica a partir de un estudio en PDF, con IA.
--
-- 1. `study_ai_drafts` es a la vez la cola del pipeline (GitHub Actions, como
--    `consultation_summaries`: reintentos y lock con `FOR UPDATE SKIP LOCKED`)
--    y el borrador que revisa el profesional. El texto extraído, el texto
--    seudonimizado y el borrador se guardan cifrados con la DEK del paciente.
-- 2. Un solo borrador vivo por documento y profesional (índice único parcial):
--    dos clics en "Armar borrador con IA" no encolan dos trabajos.
-- 3. RLS activa sin políticas y sin GRANTs para `anon`/`authenticated`: se lee
--    y se escribe solo por el backend (que además pone la autorización en el
--    WHERE de cada consulta, porque su rol hace bypass de RLS).
-- 4. La IA nunca escribe la HC: la entrada la crea el profesional al firmar
--    (`incorporated_entry_id`, único: un borrador, una entrada).

-- CreateEnum
CREATE TYPE "study_draft_status" AS ENUM ('EXTRAYENDO', 'PARA_CONFIRMAR', 'GENERANDO', 'LISTO', 'ERROR', 'FIRMADO', 'DESCARTADO');

-- CreateTable
CREATE TABLE "study_ai_drafts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "document_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "requested_by" UUID NOT NULL,
    "status" "study_draft_status" NOT NULL DEFAULT 'EXTRAYENDO',
    "extracted_text" JSONB,
    "pseudonymized_text" JSONB,
    "pseudonymized_sha256" CHAR(64),
    "draft_content" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(6),
    "last_error" VARCHAR(40),
    "confirmed_at" TIMESTAMPTZ(6),
    "generated_at" TIMESTAMPTZ(6),
    "signed_at" TIMESTAMPTZ(6),
    "discarded_at" TIMESTAMPTZ(6),
    "incorporated_entry_id" UUID,
    "content_deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "study_ai_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "study_ai_drafts_incorporated_entry_id_key" ON "study_ai_drafts"("incorporated_entry_id");

-- CreateIndex
CREATE INDEX "study_ai_drafts_status_next_attempt_at_idx" ON "study_ai_drafts"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "study_ai_drafts_patient_id_requested_by_idx" ON "study_ai_drafts"("patient_id", "requested_by");

-- CreateIndex
CREATE INDEX "study_ai_drafts_document_id_idx" ON "study_ai_drafts"("document_id");

-- AddForeignKey
ALTER TABLE "study_ai_drafts" ADD CONSTRAINT "study_ai_drafts_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "patient_documents"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "study_ai_drafts" ADD CONSTRAINT "study_ai_drafts_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("profile_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "study_ai_drafts" ADD CONSTRAINT "study_ai_drafts_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "professionals"("profile_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "study_ai_drafts" ADD CONSTRAINT "study_ai_drafts_incorporated_entry_id_fkey" FOREIGN KEY ("incorporated_entry_id") REFERENCES "clinical_record_entries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Los reintentos van de 0 a 5 (`MAX_PIPELINE_ATTEMPTS`), como en los resúmenes.
ALTER TABLE "study_ai_drafts"
    ADD CONSTRAINT "study_ai_drafts_attempts_check" CHECK ("attempts" >= 0 AND "attempts" <= 10);

-- El SHA-256 del texto que se confirma, en hexadecimal.
ALTER TABLE "study_ai_drafts"
    ADD CONSTRAINT "study_ai_drafts_sha256_check" CHECK ("pseudonymized_sha256" IS NULL OR "pseudonymized_sha256" ~ '^[0-9a-f]{64}$');

-- Un borrador vivo por documento y profesional. Prisma no modela índices
-- parciales: no lo borres al regenerar el schema.
CREATE UNIQUE INDEX "study_ai_drafts_one_active_per_document"
    ON "study_ai_drafts"("document_id", "requested_by")
    WHERE "status" NOT IN ('FIRMADO', 'DESCARTADO');

-- Nadie fuera del backend (mismo patrón que `consultation_summaries`, ENG-214).
-- Guardado por existencia de rol para que un Postgres sin los roles de Supabase
-- no aborte la migración.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.study_ai_drafts FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.study_ai_drafts FROM authenticated;
  END IF;
END $$;

-- RLS activa y cero políticas: deny-by-default para todo rol que no sea el owner.
ALTER TABLE public.study_ai_drafts ENABLE ROW LEVEL SECURITY;
