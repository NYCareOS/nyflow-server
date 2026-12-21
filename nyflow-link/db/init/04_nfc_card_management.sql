-- NYFlow Link - NFC Card Management (Registration, Duplicate Check, Auto-Numbering, Enable/Disable)
-- Zero PII: card management never exposes patient name, HN, or VN.

begin;

insert into app.app_user (id, display_name, role)
values ('00000000-0000-4000-8000-000000000003', 'ผู้ดูแลทะเบียนบัตร NFC', 'admin')
on conflict (id) do nothing;

create unique index if not exists nfc_card_label_uniq
  on app.nfc_card (upper(btrim(label)));

create table if not exists app.nfc_card_event (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references app.nfc_card(id),
  event_type text not null check (event_type in ('card_registered', 'card_renamed', 'card_disabled', 'card_enabled')),
  actor_id uuid references app.app_user(id),
  old_value text,
  new_value text,
  note text,
  created_at timestamptz not null default clock_timestamp()
);

create index if not exists nfc_card_event_card_idx
  on app.nfc_card_event (card_id, created_at desc);

create or replace function app_private.block_card_event_mutation()
returns trigger language plpgsql as $$
begin
  raise exception 'app.nfc_card_event is append-only';
end;
$$;

drop trigger if exists nfc_card_event_append_only_ud on app.nfc_card_event;
create trigger nfc_card_event_append_only_ud
  before update or delete on app.nfc_card_event
  for each row execute function app_private.block_card_event_mutation();

drop trigger if exists nfc_card_event_append_only_trunc on app.nfc_card_event;
create trigger nfc_card_event_append_only_trunc
  before truncate on app.nfc_card_event
  for each statement execute function app_private.block_card_event_mutation();

create or replace function app_private.normalize_card_uid(p_uid text)
returns text language sql immutable as $$
  select regexp_replace(upper(btrim(coalesce(p_uid, ''))), '[:\-\s]', '', 'g');
$$;

create or replace function app_private.card_actor_id()
returns uuid language plpgsql stable as $$
declare
  v_raw text := nullif(btrim(coalesce(current_setting('app.actor_id', true), '')), '');
  v_id uuid;
begin
  if v_raw is not null then
    v_id := v_raw::uuid;
    if exists (select 1 from app.app_user where id = v_id) then
      return v_id;
    end if;
  end if;
  return '00000000-0000-4000-8000-000000000003'::uuid;
end;
$$;

create or replace function app_private.card_row_json(p_card_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', c.id,
    'uid', c.uid,
    'label', c.label,
    'active', c.active,
    'created_at', c.created_at,
    'in_use', (e.id is not null),
    'status', case
      when not c.active then 'disabled'
      when e.id is not null then 'in_use'
      else 'available'
    end,
    'current_location', e.current_location,
    'current_acuity', e.current_acuity,
    'registration_status', e.registration_status,
    'arrived_at', e.arrived_at
  )
  from app.nfc_card c
  left join lateral (
    select enc.id, enc.current_location, enc.current_acuity, enc.registration_status, enc.arrived_at
      from app.nfc_assignment a
      join app.encounter enc on enc.id = a.encounter_id
     where a.card_id = c.id
       and upper_inf(a.period)
       and enc.status = 'open'
       and enc.merged_into is null
     order by lower(a.period) desc
     limit 1
  ) e on true
  where c.id = p_card_id;
$$;

create or replace function app.card_next_label(p_prefix text default 'N-', p_digits int default 4)
returns text language plpgsql stable as $$
declare
  v_prefix text := btrim(coalesce(p_prefix, ''));
  v_digits int := least(greatest(coalesce(p_digits, 4), 2), 6);
  v_max bigint := 0;
  v_next bigint;
  v_escaped text;
begin
  if v_prefix = '' then
    v_prefix := 'N-';
  end if;
  if length(v_prefix) > 20 then
    v_prefix := left(v_prefix, 20);
  end if;

  v_escaped := regexp_replace(upper(v_prefix), '([\\.^$|?*+()\[\]{}])', '\\\1', 'g');

  select coalesce(max((substring(upper(btrim(label)) from '^' || v_escaped || '([0-9]+)$'))::bigint), 0)
    into v_max
    from app.nfc_card
   where upper(btrim(label)) ~ ('^' || v_escaped || '[0-9]+$');

  v_next := v_max + 1;
  return v_prefix || lpad(v_next::text, greatest(v_digits, length(v_next::text)), '0');
end;
$$;

create or replace function app.card_lookup_uid(p_uid text, p_prefix text default 'N-')
returns jsonb language plpgsql stable as $$
declare
  v_uid text := app_private.normalize_card_uid(p_uid);
  v_card_id uuid;
begin
  if v_uid !~ '^[0-9A-F]{8}$|^[0-9A-F]{14}$' then
    return jsonb_build_object(
      'ok', false,
      'outcome', 'INVALID_UID',
      'uid', v_uid,
      'message', 'รูปแบบ UID บัตรไม่ถูกต้อง (ต้องเป็นเลขฐานสิบหก 8 หรือ 14 หลัก)'
    );
  end if;

  select id into v_card_id from app.nfc_card where uid = v_uid;
  if v_card_id is not null then
    return jsonb_build_object(
      'ok', true,
      'exists', true,
      'uid', v_uid,
      'card', app_private.card_row_json(v_card_id)
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'exists', false,
    'uid', v_uid,
    'suggested_label', app.card_next_label(p_prefix)
  );
end;
$$;

create or replace function app.card_list(
  p_filter text default 'all',
  p_search text default null,
  p_prefix text default 'N-'
)
returns jsonb language sql stable as $$
  with cards as (
    select
      c.id,
      c.uid,
      c.label,
      c.active,
      c.created_at,
      (e.id is not null) as in_use,
      case
        when not c.active then 'disabled'
        when e.id is not null then 'in_use'
        else 'available'
      end as status,
      e.current_location,
      e.current_acuity,
      e.registration_status,
      e.arrived_at
    from app.nfc_card c
    left join lateral (
      select enc.id, enc.current_location, enc.current_acuity, enc.registration_status, enc.arrived_at
        from app.nfc_assignment a
        join app.encounter enc on enc.id = a.encounter_id
       where a.card_id = c.id
         and upper_inf(a.period)
         and enc.status = 'open'
         and enc.merged_into is null
       order by lower(a.period) desc
       limit 1
    ) e on true
  ),
  summary as (
    select
      count(*)::int as total,
      count(*) filter (where active)::int as active,
      count(*) filter (where status = 'available')::int as available,
      count(*) filter (where status = 'in_use')::int as in_use,
      count(*) filter (where status = 'disabled')::int as disabled
    from cards
  ),
  filtered as (
    select *
      from cards
     where (coalesce(nullif(btrim(p_filter), ''), 'all') = 'all' or status = btrim(p_filter))
       and (
         nullif(btrim(coalesce(p_search, '')), '') is null
         or upper(label) like '%' || upper(btrim(p_search)) || '%'
         or upper(uid) like '%' || upper(btrim(p_search)) || '%'
       )
     order by created_at desc, label asc
  )
  select jsonb_build_object(
    'ok', true,
    'summary', (select to_jsonb(summary) from summary),
    'next_suggested_label', app.card_next_label(p_prefix),
    'cards', coalesce((select jsonb_agg(to_jsonb(filtered)) from filtered), '[]'::jsonb)
  );
$$;

create or replace function app.card_register(
  p_uid text,
  p_label text default null,
  p_prefix text default 'N-',
  p_note text default null
)
returns jsonb language plpgsql as $$
declare
  v_uid text := app_private.normalize_card_uid(p_uid);
  v_label text := btrim(coalesce(p_label, ''));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_actor uuid := app_private.card_actor_id();
  v_existing_id uuid;
  v_card_id uuid;
begin
  if v_uid !~ '^[0-9A-F]{8}$|^[0-9A-F]{14}$' then
    return jsonb_build_object(
      'ok', false,
      'outcome', 'INVALID_UID',
      'message', 'รูปแบบ UID บัตรไม่ถูกต้อง (ต้องเป็นเลขฐานสิบหก 8 หรือ 14 หลัก)'
    );
  end if;

  select id into v_existing_id from app.nfc_card where uid = v_uid;
  if v_existing_id is not null then
    return jsonb_build_object(
      'ok', false,
      'outcome', 'DUPLICATE_UID',
      'message', 'บัตรนี้ลงทะเบียนไว้แล้ว',
      'card', app_private.card_row_json(v_existing_id)
    );
  end if;

  if v_label = '' then
    v_label := app.card_next_label(p_prefix);
  end if;

  if length(v_label) > 40 then
    return jsonb_build_object(
      'ok', false,
      'outcome', 'INVALID_LABEL',
      'message', 'หมายเลขบัตรยาวเกิน 40 ตัวอักษร'
    );
  end if;

  if exists (select 1 from app.nfc_card where upper(btrim(label)) = upper(v_label)) then
    return jsonb_build_object(
      'ok', false,
      'outcome', 'DUPLICATE_LABEL',
      'message', 'หมายเลขบัตร "' || v_label || '" ถูกใช้งานแล้ว กรุณาใช้หมายเลขอื่น'
    );
  end if;

  insert into app.nfc_card (uid, label, active)
  values (v_uid, v_label, true)
  returning id into v_card_id;

  insert into app.nfc_card_event (card_id, event_type, actor_id, old_value, new_value, note)
  values (v_card_id, 'card_registered', v_actor, null, v_label, coalesce(v_note, 'uid=' || v_uid));

  return jsonb_build_object(
    'ok', true,
    'outcome', 'REGISTERED',
    'message', 'ลงทะเบียนบัตร ' || v_label || ' สำเร็จ',
    'card', app_private.card_row_json(v_card_id),
    'next_suggested_label', app.card_next_label(p_prefix)
  );
exception
  when unique_violation then
    select id into v_existing_id from app.nfc_card where uid = v_uid;
    if v_existing_id is not null then
      return jsonb_build_object(
        'ok', false,
        'outcome', 'DUPLICATE_UID',
        'message', 'บัตรนี้ลงทะเบียนไว้แล้ว',
        'card', app_private.card_row_json(v_existing_id)
      );
    end if;
    return jsonb_build_object(
      'ok', false,
      'outcome', 'DUPLICATE_LABEL',
      'message', 'หมายเลขบัตรซ้ำ กรุณาลองใหม่อีกครั้ง'
    );
end;
$$;

create or replace function app.card_set_active(
  p_card_id uuid,
  p_active boolean,
  p_force boolean default false,
  p_reason text default null
)
returns jsonb language plpgsql as $$
declare
  v_card app.nfc_card%rowtype;
  v_in_use boolean;
  v_actor uuid := app_private.card_actor_id();
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  select * into v_card from app.nfc_card where id = p_card_id;
  if not found then
    return jsonb_build_object('ok', false, 'outcome', 'NOT_FOUND', 'message', 'ไม่พบบัตรในระบบ');
  end if;

  if v_card.active = p_active then
    return jsonb_build_object(
      'ok', true,
      'outcome', 'NO_CHANGE',
      'message', case when p_active then 'บัตรเปิดใช้งานอยู่แล้ว' else 'บัตรปิดใช้งานอยู่แล้ว' end,
      'card', app_private.card_row_json(v_card.id)
    );
  end if;

  select exists (
    select 1
      from app.nfc_assignment a
      join app.encounter enc on enc.id = a.encounter_id
     where a.card_id = v_card.id
       and upper_inf(a.period)
       and enc.status = 'open'
       and enc.merged_into is null
  ) into v_in_use;

  if not p_active and v_in_use and not coalesce(p_force, false) then
    return jsonb_build_object(
      'ok', false,
      'outcome', 'CONFIRM_DISABLE_IN_USE',
      'message', 'บัตร ' || v_card.label || ' กำลังใช้งานอยู่กับผู้รับบริการ ยืนยันปิดใช้งาน (กรณีสูญหาย)?',
      'card', app_private.card_row_json(v_card.id)
    );
  end if;

  update app.nfc_card set active = p_active where id = v_card.id;

  insert into app.nfc_card_event (card_id, event_type, actor_id, old_value, new_value, note)
  values (
    v_card.id,
    case when p_active then 'card_enabled' else 'card_disabled' end,
    v_actor,
    case when v_card.active then 'active' else 'disabled' end,
    case when p_active then 'active' else 'disabled' end,
    coalesce(v_reason, case when not p_active and v_in_use then 'disabled while in_use' else null end)
  );

  return jsonb_build_object(
    'ok', true,
    'outcome', case when p_active then 'ENABLED' else 'DISABLED' end,
    'message', case when p_active then 'เปิดใช้งานบัตร ' || v_card.label || ' แล้ว' else 'ปิดใช้งานบัตร ' || v_card.label || ' แล้ว' end,
    'card', app_private.card_row_json(v_card.id)
  );
end;
$$;

create or replace function app.card_rename(
  p_card_id uuid,
  p_label text,
  p_reason text default null
)
returns jsonb language plpgsql as $$
declare
  v_card app.nfc_card%rowtype;
  v_label text := btrim(coalesce(p_label, ''));
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_actor uuid := app_private.card_actor_id();
begin
  select * into v_card from app.nfc_card where id = p_card_id;
  if not found then
    return jsonb_build_object('ok', false, 'outcome', 'NOT_FOUND', 'message', 'ไม่พบบัตรในระบบ');
  end if;

  if v_label = '' or length(v_label) > 40 then
    return jsonb_build_object('ok', false, 'outcome', 'INVALID_LABEL', 'message', 'หมายเลขบัตรต้องมี 1-40 ตัวอักษร');
  end if;

  if upper(btrim(v_card.label)) = upper(v_label) then
    return jsonb_build_object('ok', true, 'outcome', 'NO_CHANGE', 'message', 'หมายเลขบัตรเหมือนเดิม', 'card', app_private.card_row_json(v_card.id));
  end if;

  if exists (select 1 from app.nfc_card where id <> v_card.id and upper(btrim(label)) = upper(v_label)) then
    return jsonb_build_object('ok', false, 'outcome', 'DUPLICATE_LABEL', 'message', 'หมายเลขบัตร "' || v_label || '" ถูกใช้งานแล้ว');
  end if;

  update app.nfc_card set label = v_label where id = v_card.id;

  insert into app.nfc_card_event (card_id, event_type, actor_id, old_value, new_value, note)
  values (v_card.id, 'card_renamed', v_actor, v_card.label, v_label, v_reason);

  return jsonb_build_object(
    'ok', true,
    'outcome', 'RENAMED',
    'message', 'เปลี่ยนหมายเลขเป็น ' || v_label || ' แล้ว',
    'card', app_private.card_row_json(v_card.id)
  );
exception
  when unique_violation then
    return jsonb_build_object('ok', false, 'outcome', 'DUPLICATE_LABEL', 'message', 'หมายเลขบัตรซ้ำ');
end;
$$;

commit;
