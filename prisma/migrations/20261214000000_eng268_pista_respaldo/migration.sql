-- ENG-268: la voz del paciente grabada en el navegador del profesional, como
-- respaldo para cuando el paciente no graba su micrófono (entra desde la app
-- mobile o desde un iPhone). Aditiva: solo agrega un valor al enum.
ALTER TYPE "audio_track" ADD VALUE IF NOT EXISTS 'PACIENTE_RESPALDO';
