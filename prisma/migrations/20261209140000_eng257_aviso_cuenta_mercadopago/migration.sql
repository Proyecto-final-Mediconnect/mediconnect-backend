-- ENG-257: aviso al profesional cuando su cuenta de MercadoPago queda revocada o con error.
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'CUENTA_MERCADOPAGO';

-- Renovaciones fallidas seguidas: la cuenta pasa a ERROR (y se avisa) recién
-- después de varias, no con una caída breve de MercadoPago.
ALTER TABLE "professional_payment_accounts" ADD COLUMN "refresh_failures" INTEGER NOT NULL DEFAULT 0;
