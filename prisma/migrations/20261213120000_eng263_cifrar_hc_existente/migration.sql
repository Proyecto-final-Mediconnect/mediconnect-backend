-- ENG-263 · Cifrar en el lugar las entradas de HC que quedaron en claro.
--
-- Las entradas anteriores a ENG-216 (cifrado con DEK por paciente) se guardaron
-- en claro. `clinical_record_entries` es append-only (Ley 26.529 art. 15): el
-- trigger frena todo UPDATE, también el del dueño de la tabla.
--
-- Esta es la ÚNICA excepción, y solo para `scripts/encrypt-existing-clinical-data.ts`:
--
-- - La sesión tiene que pedirlo (`mediconnect.encrypt_existing = 'on'`, local a
--   la transacción). Ningún camino del backend lo prende.
-- - Solo de claro a cifrado: el contenido viejo no es un sobre `$enc` y el
--   nuevo sí. Nunca al revés, ni de cifrado a cifrado.
-- - Ninguna otra columna cambia: ni el hash, ni la secuencia, ni las fechas.
--
-- No altera la historia clínica: el contenido es el mismo, guardado de otra
-- forma. El hash de la cadena se calcula sobre el contenido en claro (ADR-020),
-- así que no cambia; y la verificación de integridad (ENG-85) descifra y vuelve
-- a hashear. Un sobre que no corresponda al contenido original (alguien que use
-- esta excepción para otra cosa) no descifra o da otro hash: queda detectado,
-- igual que cualquier otra manipulación.
--
-- `create or replace` reemplaza todos los atributos de la función: se repiten
-- `security definer` y `set search_path = public, pg_temp` de ENG-126 (punto 1).
-- Sin eso la función volvería a SECURITY INVOKER y resolvería `?`, `-`, `=`,
-- `jsonb_object_keys` y `to_jsonb` con el search_path de quien hace el UPDATE.

--;;
create or replace function clinical_record_entries_block_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE'
     and current_setting('mediconnect.encrypt_existing', true) = 'on'
     and not (jsonb_typeof(old.content) = 'object' and old.content ? '$enc')
     and jsonb_typeof(new.content) = 'object'
     and jsonb_typeof(new.content -> '$enc') = 'string'
     and (select count(*) from jsonb_object_keys(new.content)) = 1
     and (to_jsonb(new) - 'content') = (to_jsonb(old) - 'content')
  then
    return new;
  end if;

  raise exception
    'clinical_record_entries es append-only (Ley 26.529 art. 15): % no permitido. Una corrección es una entrada nueva con corrects_entry_id.',
    tg_op
    using errcode = '42501';
end;
$$;
