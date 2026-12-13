-- ENG-256: aviso al administrador de un reembolso que hay que devolver a mano.
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'REEMBOLSO_MANUAL';
