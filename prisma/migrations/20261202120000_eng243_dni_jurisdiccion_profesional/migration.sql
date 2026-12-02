-- ENG-243 · DNI y jurisdicción de la matrícula del profesional (ADR-021)
--
-- ⚠️ Necesita el OK explícito de Santino antes de aplicarse (lo pide el ticket).
--
-- Aditiva y nullable: los profesionales que ya existen no tienen estos datos y
-- siguen funcionando igual. Solo el registro nuevo los pide (lo valida el DTO).
--
-- 1) Columnas, con CHECK para que nada que no sea un DNI o un código de
--    jurisdicción llegue a la tabla, ni por el backend ni por el trigger.
alter table public.professionals
  add column if not exists dni varchar(8),
  add column if not exists license_jurisdiction varchar(24);

alter table public.professionals
  drop constraint if exists professionals_dni_format,
  add constraint professionals_dni_format
    check (dni is null or dni ~ '^[0-9]{7,8}$');

-- Misma lista que `src/professionals/license-jurisdiction.ts`.
alter table public.professionals
  drop constraint if exists professionals_license_jurisdiction_valid,
  add constraint professionals_license_jurisdiction_valid
    check (
      license_jurisdiction is null or license_jurisdiction in (
        'NACION', 'CABA', 'BUENOS_AIRES', 'CATAMARCA', 'CHACO', 'CHUBUT',
        'CORDOBA', 'CORRIENTES', 'ENTRE_RIOS', 'FORMOSA', 'JUJUY', 'LA_PAMPA',
        'LA_RIOJA', 'MENDOZA', 'MISIONES', 'NEUQUEN', 'RIO_NEGRO', 'SALTA',
        'SAN_JUAN', 'SAN_LUIS', 'SANTA_CRUZ', 'SANTA_FE', 'SANTIAGO_DEL_ESTERO',
        'TIERRA_DEL_FUEGO', 'TUCUMAN'
      )
    );

-- 2) El alta. Reemplaza la versión de 20260711000000_harden_signup_role con el
--    mismo comportamiento y suma los dos datos. Vienen del `raw_user_meta_data`,
--    que controla el cliente (alguien puede llamar a `auth.signUp` directo con la
--    anon key): un valor que no cumple el formato se guarda como NULL en vez de
--    hacer fallar el alta, igual que un profesional que ya existía. El backend
--    los valida antes, así que por la API siempre llegan bien.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  -- Rol pedido en el metadata del signUp (controlado por el cliente).
  v_requested public.user_role := coalesce(
    nullif(new.raw_user_meta_data ->> 'role', '')::public.user_role,
    'PACIENTE'
  );
  -- Rol efectivo: solo se aceptan roles no privilegiados por autoservicio.
  v_role public.user_role := case
    when v_requested in ('PACIENTE', 'PROFESIONAL') then v_requested
    else 'PACIENTE'
  end;
  v_dni text := new.raw_user_meta_data ->> 'dni';
  v_jurisdiction text := new.raw_user_meta_data ->> 'license_jurisdiction';
begin
  insert into public.profiles (id, email, role)
  values (new.id, new.email, v_role)
  on conflict (id) do nothing;

  -- Si es profesional, crea su fila en estado pendiente de validación.
  if v_role = 'PROFESIONAL' then
    insert into public.professionals (
      profile_id, first_name, last_name, license_number, dni, license_jurisdiction
    )
    values (
      new.id,
      coalesce(new.raw_user_meta_data ->> 'first_name', ''),
      coalesce(new.raw_user_meta_data ->> 'last_name', ''),
      coalesce(new.raw_user_meta_data ->> 'license_number', ''),
      case when v_dni ~ '^[0-9]{7,8}$' then v_dni end,
      case when v_jurisdiction in (
        'NACION', 'CABA', 'BUENOS_AIRES', 'CATAMARCA', 'CHACO', 'CHUBUT',
        'CORDOBA', 'CORRIENTES', 'ENTRE_RIOS', 'FORMOSA', 'JUJUY', 'LA_PAMPA',
        'LA_RIOJA', 'MENDOZA', 'MISIONES', 'NEUQUEN', 'RIO_NEGRO', 'SALTA',
        'SAN_JUAN', 'SAN_LUIS', 'SANTA_CRUZ', 'SANTA_FE', 'SANTIAGO_DEL_ESTERO',
        'TIERRA_DEL_FUEGO', 'TUCUMAN'
      ) then v_jurisdiction end
    )
    on conflict (profile_id) do nothing;
  end if;

  return new;
end;
$$;

-- 3) Privacidad. `authenticated` tiene SELECT sobre `professionals` con RLS de
--    la propia fila (ENG-43), así que cada profesional ve solo su DNI. El
--    catálogo y el perfil público van por Prisma con `select` explícito
--    (`CARD_SELECT`, `PUBLIC_SELECT`), que no incluye estas columnas. No se
--    agregan al GRANT de UPDATE (ENG-48): el profesional no las cambia solo.
