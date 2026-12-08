-- ENG-210 · Deudas del profesional por reembolsos que no pudo cubrir (ADR-019 §5)
--
-- ⚠️ Necesita el OK de Santino antes de aplicarse. Va después de
-- 20261207120000_eng210_comision_plataforma.
--
-- Con el split el dinero es del profesional: si devolvió un reembolso sin
-- saldo y MercadoPago lo rechazó durante 48 h (ENG-205), la plataforma le
-- paga al paciente y la parte del profesional queda como deuda. Se recupera
-- sumándola al `marketplace_fee` de sus próximos cobros, con tope por pago, o
-- con un pago manual que registra el administrador. Si a los `delist_at` sigue
-- abierta, el profesional sale del catálogo hasta saldarla.
--
-- Aditiva y vacía: hoy todos los pagos son CENTRALIZADO y no generan deuda.

do $$
begin
  if not exists (select 1 from pg_type where typname = 'professional_debt_status') then
    create type public.professional_debt_status as enum ('ABIERTA', 'SALDADA');
  end if;
  if not exists (select 1 from pg_type where typname = 'debt_recovery_source') then
    create type public.debt_recovery_source as enum ('COBRO', 'PAGO_MANUAL');
  end if;
end
$$;

create table if not exists public.professional_debts (
  id uuid primary key default gen_random_uuid(),
  professional_id uuid not null references public.professionals (profile_id) on delete restrict on update cascade,
  -- Una deuda por reembolso: registrarla dos veces sería cobrarla dos veces.
  refund_id uuid not null unique references public.refunds (id) on delete restrict on update cascade,
  amount numeric(10, 2) not null,
  balance numeric(10, 2) not null,
  status public.professional_debt_status not null default 'ABIERTA',
  -- Congelado al crearla con `platform_settings.debt_delist_days`: cambiar la
  -- configuración no adelanta ni atrasa las bajas de deudas que ya existen.
  delist_at timestamptz not null,
  settled_at timestamptz,
  created_at timestamptz not null default now(),
  constraint professional_debts_amount_positive check (amount > 0),
  constraint professional_debts_balance_range check (balance >= 0 and balance <= amount),
  constraint professional_debts_settled_consistent check (
    (status = 'SALDADA' and balance = 0 and settled_at is not null)
    or (status = 'ABIERTA' and balance > 0 and settled_at is null)
  )
);

-- El catálogo pregunta "¿tiene una deuda abierta vencida?" en cada listado.
create index if not exists professional_debts_open_idx
  on public.professional_debts (professional_id, delist_at)
  where status = 'ABIERTA';

create table if not exists public.professional_debt_recoveries (
  id uuid primary key default gen_random_uuid(),
  debt_id uuid not null references public.professional_debts (id) on delete restrict on update cascade,
  -- El cobro del que se descontó (COBRO). NULL en un PAGO_MANUAL.
  payment_id uuid references public.payments (id) on delete restrict on update cascade,
  source public.debt_recovery_source not null,
  amount numeric(10, 2) not null,
  -- El administrador que registró un pago manual, y su nota.
  recorded_by uuid references public.profiles (id) on delete restrict on update cascade,
  note text,
  created_at timestamptz not null default now(),
  constraint professional_debt_recoveries_amount_positive check (amount > 0),
  constraint professional_debt_recoveries_source_consistent check (
    (source = 'COBRO' and payment_id is not null)
    or (source = 'PAGO_MANUAL' and payment_id is null and recorded_by is not null)
  )
);

create index if not exists professional_debt_recoveries_debt_id_idx
  on public.professional_debt_recoveries (debt_id);

-- Solo el backend: el profesional ve las suyas por `GET /professionals/me/debts`.
alter table public.professional_debts enable row level security;
alter table public.professional_debt_recoveries enable row level security;
revoke all on public.professional_debts from anon, authenticated;
revoke all on public.professional_debt_recoveries from anon, authenticated;
