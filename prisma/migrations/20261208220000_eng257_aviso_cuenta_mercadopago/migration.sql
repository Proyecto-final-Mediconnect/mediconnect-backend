-- ENG-257: aviso al profesional cuando su cuenta de MercadoPago queda revocada o con error.
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'CUENTA_MERCADOPAGO';
