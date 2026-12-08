-- ENG-255: aviso al profesional sin cuenta de MercadoPago vinculada de cuándo se prende el split.
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'ACTIVACION_COBRO_SPLIT';
