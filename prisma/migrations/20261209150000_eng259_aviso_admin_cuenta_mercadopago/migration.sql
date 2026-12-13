-- ENG-259: aviso al administrador cuando la cuenta de MercadoPago de un profesional queda revocada o con error.
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'CUENTA_MERCADOPAGO_ADMIN';
