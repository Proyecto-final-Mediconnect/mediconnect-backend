-- ENG-264: la campanita se entera al instante de un aviso nuevo, por Supabase
-- Realtime, igual que el chat (ENG-70, `eng70_chat_rls`).
--
-- Realtime le entrega a cada suscriptor solo las filas que RLS le deja leer.
-- Hasta ahora `authenticated` no tenía ningún permiso sobre `notifications`
-- (ENG-68): se agrega el mínimo para que el socket funcione.
--
-- **El evento es solo una señal.** El cliente, al recibirlo, vuelve a pedir la
-- bandeja a `GET /notifications/me`, que arma el texto. Por eso el grant es por
-- columna y deja afuera `type`, `payload` y `appointment_id`: el contenido del
-- aviso (montos, nombres) no viaja por el socket ni queda expuesto por
-- PostgREST.
--
-- Solo lectura: marcar leído sigue pasando por el backend.

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant select (id, user_id, channel, read_at, created_at)
      on public.notifications to authenticated;
  end if;
end $$;
--;;
-- Solo los avisos in-app propios: los registros de mail y push no le sirven a
-- la campanita y despertarían un refetch de más. `(select auth.uid())` para que
-- Postgres lo evalúe una vez por statement. La política restrictiva
-- `mfa_aal2_required` sigue aplicando encima.
drop policy if exists notifications_select_own_in_app on public.notifications;
--;;
create policy notifications_select_own_in_app on public.notifications
  for select
  to authenticated
  using (user_id = (select auth.uid()) and channel = 'IN_APP');
--;;
-- El guard es para el Postgres de docker-compose y de CI, donde no existe la
-- publicación. Sin `replica identity full`: el UPDATE de `read_at` llega con
-- las columnas nuevas, y con eso alcanza para refrescar otra pestaña.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1
         from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'notifications'
     ) then
    alter publication supabase_realtime add table public.notifications;
  end if;
end $$;
