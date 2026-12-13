-- ENG-261: un reembolso RECHAZADO es uno que MercadoPago no pudo devolver (con
-- split, porque se perdió el acceso a la cuenta del profesional). Alguien de
-- MediConnect se lo devuelve al paciente por fuera, y estas columnas registran
-- quién, cuándo y cómo, para que la lista del administrador muestre solo los que
-- faltan. Es aditiva: `refunds` ya tiene RLS y revoke desde ENG-205.
alter table public.refunds
  add column manual_returned_at timestamptz(6),
  add column manual_returned_by uuid references public.profiles (id) on delete restrict on update cascade,
  add column manual_return_note text,
  add constraint refunds_manual_return_consistent check (
    (manual_returned_at is null and manual_returned_by is null and manual_return_note is null)
    or (status = 'RECHAZADO' and manual_returned_at is not null and manual_returned_by is not null and manual_return_note is not null)
  );
