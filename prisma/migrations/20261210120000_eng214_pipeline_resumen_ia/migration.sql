-- ENG-214 — Cola del pipeline de IA y fragmentos de audio de la consulta
-- (ADR-020, puntos 2, 6, 7, 10 y 11).
--
-- 1. `consultation_summaries` pasa a ser también la cola de trabajos: una fila
--    por consulta grabada, con el estado del proceso (`pipeline_status`), los
--    reintentos y el lock con que la toma el pipeline (`FOR UPDATE SKIP LOCKED`).
--    `status` sigue siendo la revisión del profesional (PENDIENTE_VALIDACION,
--    VALIDADO, DESCARTADO).
-- 2. `transcription_text` (texto en claro, que nadie usaba) se reemplaza por
--    `transcript` (jsonb): se guarda cifrado con la DEK del paciente, como
--    `summary_content`.
-- 3. `consultation_audio_chunks`: los fragmentos de audio que sube el navegador
--    del profesional (ENG-125). Es el contrato entre la captura y el pipeline.
-- 4. Bucket privado `consultation-audio`: lo escribe y lo lee solo el backend
--    (service role), con cada fragmento cifrado. Ninguna política para
--    `authenticated`.
-- 5. RLS activa sin políticas en las dos tablas: la transcripción y el resumen se
--    leen solo a través del backend (ADR-020, punto 11).
--
-- Las filas de `consultation_summaries` que ya existían (solo las del seed de
-- demo) quedan LISTO: tienen resumen y no hay nada que procesar.

-- CreateEnum
CREATE TYPE "summary_pipeline_status" AS ENUM ('EN_COLA', 'PROCESANDO', 'LISTO', 'ERROR');

-- CreateEnum
CREATE TYPE "audio_track" AS ENUM ('PROFESIONAL', 'PACIENTE');

-- AlterEnum
ALTER TYPE "notification_type" ADD VALUE 'RESUMEN_IA_LISTO';

-- AlterTable
ALTER TABLE "consultation_summaries" DROP COLUMN "transcription_text";
ALTER TABLE "consultation_summaries"
    ADD COLUMN "transcript" JSONB,
    ADD COLUMN "pipeline_status" "summary_pipeline_status" NOT NULL DEFAULT 'EN_COLA',
    ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN "locked_until" TIMESTAMPTZ(6),
    ADD COLUMN "last_error" VARCHAR(40),
    ADD COLUMN "audio_deleted_at" TIMESTAMPTZ(6),
    ADD COLUMN "transcript_deleted_at" TIMESTAMPTZ(6),
    ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "consultation_summaries" SET "pipeline_status" = 'LISTO' WHERE "summary_content" IS NOT NULL;

-- Los reintentos van de 0 a 5 (`MAX_PIPELINE_ATTEMPTS`).
ALTER TABLE "consultation_summaries"
    ADD CONSTRAINT "consultation_summaries_attempts_check" CHECK ("attempts" >= 0 AND "attempts" <= 10);

-- CreateIndex
CREATE INDEX "consultation_summaries_pipeline_status_next_attempt_at_idx" ON "consultation_summaries"("pipeline_status", "next_attempt_at");

-- CreateTable
CREATE TABLE "consultation_audio_chunks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "consultation_id" UUID NOT NULL,
    "track" "audio_track" NOT NULL,
    "sequence" INTEGER NOT NULL,
    "object_path" VARCHAR(200) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_audio_chunks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "consultation_audio_chunks_sequence_check" CHECK ("sequence" >= 0),
    CONSTRAINT "consultation_audio_chunks_size_check" CHECK ("size_bytes" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "consultation_audio_chunks_consultation_id_track_sequence_key" ON "consultation_audio_chunks"("consultation_id", "track", "sequence");

-- CreateIndex
CREATE INDEX "consultation_audio_chunks_created_at_idx" ON "consultation_audio_chunks"("created_at");

-- AddForeignKey
ALTER TABLE "consultation_audio_chunks" ADD CONSTRAINT "consultation_audio_chunks_consultation_id_fkey" FOREIGN KEY ("consultation_id") REFERENCES "consultations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Nadie fuera del backend (mismo patrón que `patient_data_keys`, ENG-216).
-- Guardado por existencia de rol para que un Postgres sin los roles de Supabase
-- (CI) no aborte la migración.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.consultation_summaries FROM anon;
    REVOKE ALL ON public.consultation_audio_chunks FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.consultation_summaries FROM authenticated;
    REVOKE ALL ON public.consultation_audio_chunks FROM authenticated;
  END IF;
END $$;

-- RLS activa y cero políticas: deny-by-default para todo rol que no sea el owner.
ALTER TABLE public.consultation_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consultation_audio_chunks ENABLE ROW LEVEL SECURITY;

-- Bucket del audio. Como en ENG-102, el schema `storage` no existe en el
-- Postgres local: el bloque se saltea y el DDL va por `execute`.
do $do$
begin
  if to_regclass('storage.objects') is null then
    raise notice
      'ENG-214: schema "storage" ausente (Postgres local) — se saltea el bucket del audio';
    return;
  end if;

  execute $sql$
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values (
      'consultation-audio',
      'consultation-audio',
      false,
      5242880, -- 5 MB: un fragmento de un minuto en Opus a 24 kbps pesa ~180 KB
      -- Cifrado (octet-stream) o, con el cifrado apagado en local, el audio tal cual.
      array['application/octet-stream', 'audio/webm', 'audio/ogg']
    )
    on conflict (id) do update
      set public = excluded.public,
          file_size_limit = excluded.file_size_limit,
          allowed_mime_types = excluded.allowed_mime_types
  $sql$;
end
$do$;
