-- ENG-254 · Conciliación diaria de los pagos con MercadoPago
--
-- ⚠️ Necesita el OK de Santino antes de aplicarse (mismo criterio que ENG-210).
--
-- El job `reconcile-payments` vuelve a pedirle a MercadoPago los pagos del día
-- anterior (y los que tienen el desglose incompleto) y compara estado, monto,
-- costo de MercadoPago, fecha de liberación, cuenta que cobró y, con split, el
-- `marketplace_fee`. Cada diferencia queda acá hasta que desaparece.
--
-- Aditiva: una tabla nueva y vacía, y una columna nullable en `payments`.

-- Con split, el `marketplace_fee` con el que se creó la preferencia (comisión +
-- deuda planificada). La conciliación compara contra esto: el webhook reemplaza
-- `debt_recovered_amount` por lo que de verdad se recuperó, pero MercadoPago
-- retuvo lo planificado. Los pagos anteriores quedan en `null` y la
-- conciliación no les compara el `marketplace_fee`.
alter table public.payments
  add column if not exists marketplace_fee decimal(10, 2);

create table if not exists public.payment_reconciliation_issues (
  id uuid not null default gen_random_uuid(),
  payment_id uuid not null,
  field varchar(30) not null,
  -- Lo que tenemos registrado y lo que informa MercadoPago, como texto.
  expected text,
  actual text,
  detected_at timestamptz(6) not null default now(),
  resolved_at timestamptz(6),
  constraint payment_reconciliation_issues_pkey primary key (id),
  constraint payment_reconciliation_issues_payment_id_fkey
    foreign key (payment_id) references public.payments (id)
    on delete restrict on update cascade,
  constraint payment_reconciliation_issues_field_check check (
    field in (
      'status',
      'amount',
      'mercadopago_fee',
      'money_release_date',
      'collector_id',
      'marketplace_fee'
    )
  ),
  constraint payment_reconciliation_issues_resolved_after_detected
    check (resolved_at is null or resolved_at >= detected_at)
);

create index if not exists payment_reconciliation_issues_payment_id_idx
  on public.payment_reconciliation_issues (payment_id);

-- Idempotencia del job: una sola diferencia abierta por pago y campo. Correrlo
-- dos veces (o que coincidan `pg_cron` y un reintento) no la duplica. Parcial:
-- una diferencia resuelta puede volver a aparecer después.
create unique index if not exists payment_reconciliation_issues_open_key
  on public.payment_reconciliation_issues (payment_id, field)
  where resolved_at is null;

-- Solo el backend: el administrador las ve por `GET /admin/reconciliation-issues`.
alter table public.payment_reconciliation_issues enable row level security;
revoke all on public.payment_reconciliation_issues from anon, authenticated;
