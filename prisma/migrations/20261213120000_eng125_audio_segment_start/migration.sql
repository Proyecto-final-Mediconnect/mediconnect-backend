-- ENG-125 — Cada participante graba su propio micrófono, así que las pistas no
-- arrancan juntas y una recarga abre una grabación nueva. Para intercalarlas por
-- tiempo hace falta saber cuándo empezó cada grabación.
ALTER TABLE "consultation_audio_chunks" ADD COLUMN "segment_started_at" TIMESTAMPTZ(6);
