-- De quién es la cuenta de MercadoPago vinculada, para que el profesional la
-- reconozca: el número de usuario no le dice nada. El email se guarda
-- enmascarado (`ju***@gmail.com`): alcanza para reconocerla y no hace falta más.
ALTER TABLE "professional_payment_accounts"
  ADD COLUMN IF NOT EXISTS "holder_name" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "holder_email_masked" VARCHAR(120);
