-- ENG-260: contracargos. Un paciente desconoce el pago ante su banco y
-- MercadoPago le retiene el monto al vendedor (con split, el profesional).
-- El webhook pasa el pago a CONTRACARGO y avisa al administrador y al
-- profesional. Aditiva: valores nuevos de enum y una columna nullable.
ALTER TYPE "payment_status" ADD VALUE IF NOT EXISTS 'CONTRACARGO';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'CONTRACARGO';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'CONTRACARGO_ADMIN';

alter table public.payments add column if not exists charged_back_at timestamptz(6);
