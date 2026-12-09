-- ENG-210 · Base del modelo de cobro: comisión de la plataforma y desglose (ADR-019)
--
-- ⚠️ Necesita el OK de Santino antes de aplicarse (mismo criterio que ENG-243).
--
-- Aditiva: no cambia nada de lo que ya funciona. Los turnos y pagos anteriores
-- quedan con las columnas nuevas en NULL, que significa "anterior al modelo de
-- comisión" (ADR-019 §9). No depende de MercadoPago: el split (OAuth,
-- `marketplace_fee`) va en otro PR sobre esta base.

-- 1) Configuración de la plataforma (ADR-019 §2 y §5): una sola fila.
--    En tabla y no en constantes para poder cambiarla sin deploy. Un cambio
--    afecta solo a las reservas nuevas: el porcentaje se congela en el turno.
create table if not exists public.platform_settings (
  id smallint primary key default 1,
  commission_first_percent numeric(5, 2) not null default 10,
  commission_followup_percent numeric(5, 2) not null default 5,
  debt_recovery_cap_percent numeric(5, 2) not null default 50,
  debt_delist_days smallint not null default 30,
  updated_at timestamptz not null default now(),
  constraint platform_settings_singleton check (id = 1),
  constraint platform_settings_commission_first_range
    check (commission_first_percent >= 0 and commission_first_percent <= 100),
  constraint platform_settings_commission_followup_range
    check (commission_followup_percent >= 0 and commission_followup_percent <= 100),
  constraint platform_settings_debt_cap_range
    check (debt_recovery_cap_percent > 0 and debt_recovery_cap_percent <= 100),
  constraint platform_settings_delist_days_positive check (debt_delist_days > 0)
);

insert into public.platform_settings (id) values (1) on conflict (id) do nothing;

-- Solo la lee y la escribe el backend (owner). Sin GRANTs para los clientes:
-- los porcentajes públicos salen por `GET /config`.
alter table public.platform_settings enable row level security;
revoke all on public.platform_settings from anon, authenticated;

-- 2) Comisión congelada en el turno (ADR-019 §2). La escribe el backend al
--    reservar (desde ENG-175 es el único que inserta). `authenticated` solo
--    tiene SELECT sobre `appointments`, así que no la puede tocar.
alter table public.appointments
  add column if not exists commission_percent numeric(5, 2),
  add column if not exists is_first_consultation boolean;

alter table public.appointments
  drop constraint if exists appointments_commission_percent_range,
  add constraint appointments_commission_percent_range
    check (commission_percent is null or (commission_percent >= 0 and commission_percent <= 100));

-- 3) Desglose de cada pago (ADR-019 §7 y §9).
do $$
begin
  if not exists (select 1 from pg_type where typname = 'payment_model') then
    create type public.payment_model as enum ('CENTRALIZADO', 'SPLIT');
  end if;
end
$$;

-- `CENTRALIZADO`: el dinero entra a la cuenta de la plataforma (todo lo que hay
-- hoy). `SPLIT`: entra a la cuenta del profesional y la plataforma cobra el
-- `marketplace_fee`. Los reembolsos usan el token de una u otra cuenta según esto.
alter table public.payments
  add column if not exists model public.payment_model not null default 'CENTRALIZADO',
  add column if not exists collector_id text,
  add column if not exists commission_percent numeric(5, 2),
  add column if not exists commission_amount numeric(10, 2),
  add column if not exists mercadopago_fee numeric(10, 2),
  add column if not exists net_amount numeric(10, 2),
  add column if not exists money_release_date timestamptz,
  add column if not exists debt_recovered_amount numeric(10, 2);

alter table public.payments
  drop constraint if exists payments_breakdown_non_negative,
  add constraint payments_breakdown_non_negative
    check (
      (commission_percent is null or (commission_percent >= 0 and commission_percent <= 100))
      and (commission_amount is null or commission_amount >= 0)
      and (mercadopago_fee is null or mercadopago_fee >= 0)
      and (debt_recovered_amount is null or debt_recovered_amount >= 0)
    );
