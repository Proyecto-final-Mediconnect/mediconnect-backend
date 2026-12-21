-- ENG-295: aviso al paciente cuando su reserva se libera por falta de pago.
-- Solo suma un valor al enum: no toca filas.
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'RESERVA_VENCIDA';
