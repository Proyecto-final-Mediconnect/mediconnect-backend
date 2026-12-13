-- ENG-125 — Cada fragmento dice a qué grabación (un `MediaRecorder` de la web)
-- pertenece. Con la consulta abierta en dos pestañas, las dos graban la misma
-- pista y sus fragmentos se intercalaban: el pipeline pegaba clusters de dos
-- contenedores distintos. La web anterior no manda el id: queda en ceros y el
-- pipeline separa esas grabaciones por la cabecera WebM, como antes.
-- Solo agrega una columna con default y cambia la unique: no toca datos.

-- DropIndex
DROP INDEX "consultation_audio_chunks_consultation_id_track_sequence_key";

-- AlterTable
ALTER TABLE "consultation_audio_chunks" ADD COLUMN     "recording_id" UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid;

-- CreateIndex
CREATE UNIQUE INDEX "consultation_audio_chunks_consultation_id_track_recording_i_key" ON "consultation_audio_chunks"("consultation_id", "track", "recording_id", "sequence");
