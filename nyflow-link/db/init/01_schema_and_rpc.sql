-- NYCare Registration Link V1 - Standalone Docker Compose Schema & RPCs
-- Mirrors supabase/migrations/20261220000000_registration_link_v1.sql
-- Synthetic data only until hospital IT approval and EC scope are finalised.

create extension if not exists pgcrypto;
create extension if not exists btree_gist;

create schema if not exists app;
create schema if not exists app_private;

create type app.encounter_location as enum ('er', 'opd', 'triage', 'registration', 'pharmacy');
create type app.encounter_status as enum ('open', 'closed');
create type app.registration_status as enum ('temporary', 'pending_vn', 'bound');
create type app.patient_sex as enum ('male', 'female', 'other', 'unknown');

create table app.app_user (
  id uuid primary key default gen_random_uuid(),
  display_name text not null,
  role text not null default 'nurse',
  created_at timestamptz not null default now()
);

create table app.patient (
  id uuid primary key default gen_random_uuid(),
  hn text unique not null,
  display_name text not null,
  birthdate date,
  sex app.patient_sex not null default 'unknown',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table app.his_patient (
  hn text primary key,
  title text,
  first_name text,
  last_name text,
  birthdate date,
  sex app.patient_sex not null default 'unknown',
  updated_at timestamptz not null default now()
);

create table app.his_visit (
  vn text primary key,
  hn text not null references app.his_patient(hn),
  service_point text not null,
  visit_type text not null default 'OPD',
  registered_at timestamptz not null default now()
);
create index his_visit_hn_idx on app.his_visit (hn);

create table app.encounter (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid references app.patient(id),
  his_visit_number text,
  current_location app.encounter_location not null default 'er',
  current_acuity text,
  status app.encounter_status not null default 'open',
  registration_status app.registration_status not null default 'temporary',
  arrived_at timestamptz not null default clock_timestamp(),
  registration_at timestamptz,
  pending_hn text,
  verified_by uuid references app.app_user(id),
  verified_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  constraint encounter_registration_shape check (
    (registration_status = 'temporary' and his_visit_number is null) or
    (registration_status = 'pending_vn' and his_visit_number is null and pending_hn is not null) or
    (registration_status = 'bound' and patient_id is not null and his_visit_number is not null)
  )
);

create unique index encounter_his_visit_number_uniq
  on app.encounter (his_visit_number)
  where his_visit_number is not null;

create table app.nfc_card (
  id uuid primary key default gen_random_uuid(),
  uid text unique not null check (uid ~ '^[0-9A-F]{8}$|^[0-9A-F]{14}$'),
  label text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table app.nfc_assignment (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references app.nfc_card(id),
  encounter_id uuid not null references app.encounter(id),
  period tstzrange not null default tstzrange(clock_timestamp(), null, '[)'),
  assigned_by uuid references app.app_user(id),
  exclude using gist (card_id with =, period with &&)
);

create table app.registration_binding_session (
  id uuid primary key default gen_random_uuid(),
  workstation_id text not null check (length(btrim(workstation_id)) > 0),
  device_label text,
  card_id uuid not null references app.nfc_card(id),
  assignment_id uuid not null references app.nfc_assignment(id),
  encounter_id uuid not null references app.encounter(id),
  opened_by uuid not null references app.app_user(id),
  opened_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  state text not null default 'CARD_DETECTED'
        check (state in ('CARD_DETECTED', 'ALREADY_BOUND', 'BOUND', 'PENDING_VN', 'CANCELLED', 'EXPIRED')),
  active boolean not null default true,
  check (expires_at > opened_at)
);

create unique index registration_session_one_active_per_ws
  on app.registration_binding_session (workstation_id)
  where active;

create table app.registration_idempotency (
  idempotency_key text primary key check (length(btrim(idempotency_key)) > 0),
  actor_id uuid not null references app.app_user(id),
  created_at timestamptz not null default clock_timestamp(),
  response jsonb not null
);

create table app.encounter_event (
  id uuid primary key default gen_random_uuid(),
  encounter_id uuid not null references app.encounter(id),
  event_type text not null,
  actor_id uuid references app.app_user(id),
  entity_type text,
  entity_id uuid,
  old_value text,
  new_value text,
  note text,
  created_at timestamptz not null default clock_timestamp()
);

-- ============================================================
-- Helpers
-- ============================================================
create or replace function app_private.current_actor_id()
returns uuid
language sql stable
as $$
  select coalesce(
    nullif(current_setting('app.actor_id', true), '')::uuid,
    '00000000-0000-4000-8000-000000000001'::uuid
  );
$$;

create or replace function app_private.nfc_normalize_uid(p_raw text)
returns text
language sql immutable
as $$
  select upper(regexp_replace(coalesce(p_raw, ''), '[^0-9a-fA-F]', '', 'g'));
$$;

create or replace function app_private.registration_normalize_hn(p_raw text)
returns text
language sql immutable
as $$
  select regexp_replace(
    translate(
      coalesce(btrim(p_raw), ''),
      'ๅ/-ภถุึคตจ+๑๒๓๔ู฿๕๖๗',
      '12345678901234567890'
    ),
    '[^0-9]', '', 'g'
  );
$$;

create or replace function app_private.log_encounter_event(
  p_encounter_id uuid,
  p_event_type text,
  p_actor_id uuid,
  p_entity_type text,
  p_entity_id uuid,
  p_old_value text,
  p_new_value text,
  p_note text
)
returns void
language sql
as $$
  insert into app.encounter_event (
    encounter_id, event_type, actor_id, entity_type, entity_id, old_value, new_value, note
  )
  values (
    p_encounter_id, p_event_type, p_actor_id, p_entity_type, p_entity_id, p_old_value, p_new_value, p_note
  );
$$;

-- ============================================================
-- RPC 1: open temporary visit + assign NFC card
-- ============================================================
create or replace function app.registration_open_temporary_visit(
  p_card_uid text,
  p_location app.encounter_location default 'er',
  p_arrived_at timestamptz default null
)
returns jsonb
language plpgsql
as $$
declare
  v_uid text := app_private.nfc_normalize_uid(p_card_uid);
  v_card app.nfc_card;
  v_enc_id uuid;
  v_assign_id uuid;
  v_arrived timestamptz := coalesce(p_arrived_at, clock_timestamp());
  v_actor uuid := app_private.current_actor_id();
begin
  select * into v_card from app.nfc_card where uid = v_uid and active;
  if v_card.id is null then
    raise exception 'unknown NFC card %', v_uid using errcode = 'P0002';
  end if;

  insert into app.encounter (patient_id, his_visit_number, current_location, status, registration_status, arrived_at)
  values (null, null, p_location, 'open', 'temporary', v_arrived)
  returning id into v_enc_id;

  insert into app.nfc_assignment (card_id, encounter_id, assigned_by)
  values (v_card.id, v_enc_id, v_actor)
  returning id into v_assign_id;

  perform app_private.log_encounter_event(
    v_enc_id, 'temporary_visit_opened', v_actor, 'encounter', v_enc_id,
    null, 'temporary', 'arrived_at=' || v_arrived::text
  );

  return jsonb_build_object(
    'ok', true,
    'encounter_id', v_enc_id,
    'assignment_id', v_assign_id,
    'card_uid', v_uid,
    'arrived_at', v_arrived,
    'registration_status', 'temporary'
  );
end;
$$;

-- ============================================================
-- RPC 2: open workstation-scoped binding session
-- ============================================================
create or replace function app.registration_open_session(
  p_workstation_id text,
  p_card_uid text,
  p_device_label text default null,
  p_ttl_seconds int default 120
)
returns jsonb
language plpgsql
as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_uid text := app_private.nfc_normalize_uid(p_card_uid);
  v_card app.nfc_card;
  v_assign app.nfc_assignment;
  v_enc app.encounter;
  v_state text;
  v_sess_id uuid;
  v_expires timestamptz;
  v_actor uuid := app_private.current_actor_id();
begin
  if v_ws = '' then
    raise exception 'workstation_id is required' using errcode = '22023';
  end if;
  if p_ttl_seconds < 10 or p_ttl_seconds > 600 then
    raise exception 'ttl_seconds must be between 10 and 600' using errcode = '22023';
  end if;

  select * into v_card from app.nfc_card where uid = v_uid;
  if v_card.id is null then
    raise exception 'unknown NFC card %', v_uid using errcode = 'P0002';
  end if;

  select * into v_assign
    from app.nfc_assignment
   where card_id = v_card.id and upper_inf(period)
   limit 1;
  if v_assign.id is null then
    raise exception 'NFC card % is not assigned to an active Encounter', v_card.label using errcode = 'P0002';
  end if;

  select * into v_enc from app.encounter where id = v_assign.encounter_id;

  update app.registration_binding_session
     set active = false,
         state = case when state = 'CARD_DETECTED' then 'CANCELLED' else state end
   where workstation_id = v_ws and active;

  v_state := case when v_enc.registration_status = 'bound' then 'ALREADY_BOUND' else 'CARD_DETECTED' end;
  v_expires := clock_timestamp() + make_interval(secs => p_ttl_seconds);

  insert into app.registration_binding_session (
    workstation_id, device_label, card_id, assignment_id, encounter_id,
    opened_by, expires_at, state, active
  )
  values (
    v_ws, p_device_label, v_card.id, v_assign.id, v_enc.id,
    v_actor, v_expires, v_state, true
  )
  returning id into v_sess_id;

  return jsonb_build_object(
    'ok', true,
    'session_id', v_sess_id,
    'workstation_id', v_ws,
    'card_uid', v_uid,
    'card_label', v_card.label,
    'assignment_id', v_assign.id,
    'state', v_state,
    'expires_at', v_expires,
    'encounter', jsonb_build_object(
      'id', v_enc.id,
      'arrived_at', v_enc.arrived_at,
      'current_location', v_enc.current_location,
      'current_acuity', v_enc.current_acuity,
      'registration_status', v_enc.registration_status,
      'his_visit_number', v_enc.his_visit_number,
      'pending_hn', v_enc.pending_hn
    )
  );
end;
$$;

-- ============================================================
-- RPC 3: lookup today's HIS visits by Barcode HN
-- ============================================================
create or replace function app.registration_lookup_by_hn(
  p_raw_hn text,
  p_service_date date default (now() at time zone 'Asia/Bangkok')::date
)
returns jsonb
language plpgsql
as $$
declare
  v_hn text := app_private.registration_normalize_hn(p_raw_hn);
  v_visits jsonb;
  v_count int;
begin
  if v_hn = '' or length(v_hn) > 12 then
    return jsonb_build_object('ok', false, 'error', 'invalid_hn');
  end if;

  select coalesce(jsonb_agg(
           jsonb_build_object(
             'vn', v.vn,
             'hn', v.hn,
             'service_point', v.service_point,
             'visit_type', v.visit_type,
             'registered_at', v.registered_at,
             'display_name', coalesce(nullif(btrim(concat_ws(' ', p.title, p.first_name, p.last_name)), ''), 'ไม่ระบุชื่อ'),
             'birthdate', p.birthdate,
             'sex', coalesce(p.sex::text, 'unknown'),
             'already_bound', exists(select 1 from app.encounter e where e.his_visit_number = v.vn)
           ) order by v.registered_at desc nulls last, v.vn desc
         ), '[]'::jsonb),
         count(*)
    into v_visits, v_count
    from app.his_visit v
    left join app.his_patient p on p.hn = v.hn
   where v.hn = v_hn
     and (v.registered_at is null or (v.registered_at at time zone 'Asia/Bangkok')::date = p_service_date);

  return jsonb_build_object(
    'ok', true,
    'hn', v_hn,
    'was_thai_converted', (v_hn <> regexp_replace(coalesce(btrim(p_raw_hn), ''), '[^0-9]', '', 'g')),
    'count', v_count,
    'multiple', (v_count > 1),
    'visits', v_visits
  );
end;
$$;

-- ============================================================
-- RPC 4: atomic bind (BOUND or PENDING_VN fallback)
-- ============================================================
create or replace function app.registration_bind(
  p_session_id uuid,
  p_workstation_id text,
  p_raw_hn text,
  p_his_vn text,
  p_identity_verified boolean,
  p_idempotency_key text,
  p_allow_pending_vn boolean default false
)
returns jsonb
language plpgsql
as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_hn text := app_private.registration_normalize_hn(p_raw_hn);
  v_vn text := nullif(btrim(coalesce(p_his_vn, '')), '');
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_cached jsonb;
  v_sess app.registration_binding_session;
  v_enc app.encounter;
  v_his_v app.his_visit;
  v_his_p app.his_patient;
  v_patient_id uuid;
  v_now timestamptz := clock_timestamp();
  v_actor uuid := app_private.current_actor_id();
  v_res jsonb;
begin
  if v_key = '' then
    raise exception 'idempotency_key is required' using errcode = '22023';
  end if;

  select response into v_cached
    from app.registration_idempotency
   where idempotency_key = v_key;
  if v_cached is not null then
    return v_cached;
  end if;

  if v_hn = '' or length(v_hn) > 12 then
    return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'รูปแบบ HN ไม่ถูกต้อง');
  end if;

  select * into v_sess
    from app.registration_binding_session
   where id = p_session_id
   for update;

  if v_sess.id is null or not v_sess.active or v_sess.workstation_id <> v_ws then
    return jsonb_build_object('ok', false, 'outcome', 'SESSION_EXPIRED', 'message', 'Session ไม่ตรงกับเครื่องหรือถูกแทนที่แล้ว');
  end if;
  if v_now > v_sess.expires_at then
    update app.registration_binding_session set active = false, state = 'EXPIRED' where id = v_sess.id;
    return jsonb_build_object('ok', false, 'outcome', 'SESSION_EXPIRED', 'message', 'Session หมดอายุ กรุณาแตะบัตรใหม่');
  end if;

  select * into v_enc from app.encounter where id = v_sess.encounter_id for update;
  if v_enc.id is null or v_enc.status <> 'open' then
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'Encounter ปิดไปแล้ว');
  end if;

  if v_enc.registration_status = 'bound' then
    if v_vn is not null and v_enc.his_visit_number = v_vn then
      v_res := jsonb_build_object(
        'ok', true, 'outcome', 'ALREADY_BOUND',
        'encounter_id', v_enc.id, 'his_vn', v_enc.his_visit_number, 'arrived_at', v_enc.arrived_at
      );
      insert into app.registration_idempotency (idempotency_key, actor_id, response)
      values (v_key, v_actor, v_res) on conflict do nothing;
      return v_res;
    end if;
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'บัตรนี้ผูกกับ VN อื่นแล้ว');
  end if;

  if v_vn is null then
    if not p_allow_pending_vn then
      return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'ยังไม่ได้เลือก VN');
    end if;

    update app.encounter
       set registration_status = 'pending_vn',
           pending_hn = v_hn,
           verified_by = v_actor,
           verified_at = v_now
     where id = v_enc.id;

    update app.registration_binding_session
       set active = false, state = 'PENDING_VN'
     where id = v_sess.id;

    perform app_private.log_encounter_event(
      v_enc.id, 'registration_pending_vn', v_actor, 'registration_binding_session', v_sess.id,
      v_enc.registration_status::text, 'pending_vn', 'ws=' || v_ws
    );

    v_res := jsonb_build_object(
      'ok', true, 'outcome', 'PENDING_VN',
      'encounter_id', v_enc.id, 'his_hn', v_hn, 'arrived_at', v_enc.arrived_at
    );
    insert into app.registration_idempotency (idempotency_key, actor_id, response)
    values (v_key, v_actor, v_res) on conflict do nothing;
    return v_res;
  end if;

  if not coalesce(p_identity_verified, false) then
    return jsonb_build_object('ok', false, 'outcome', 'IDENTITY_NOT_VERIFIED', 'message', 'ต้องยืนยันตัวตนผู้ป่วยอย่างน้อย 2 ตัวระบุก่อนผูก');
  end if;

  select * into v_his_v from app.his_visit where vn = v_vn and hn = v_hn;
  if v_his_v.vn is null then
    return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'ไม่พบ VN นี้สำหรับ HN ที่สแกน');
  end if;

  select * into v_his_p from app.his_patient where hn = v_hn;
  insert into app.patient (hn, display_name, birthdate, sex)
  values (
    v_hn,
    coalesce(nullif(btrim(concat_ws(' ', v_his_p.title, v_his_p.first_name, v_his_p.last_name)), ''), 'HN ' || v_hn),
    v_his_p.birthdate,
    coalesce(v_his_p.sex, 'unknown')
  )
  on conflict (hn) do update set updated_at = now()
  returning id into v_patient_id;

  begin
    update app.encounter
       set patient_id = v_patient_id,
           his_visit_number = v_vn,
           pending_hn = null,
           registration_status = 'bound',
           registration_at = coalesce(v_his_v.registered_at, v_now),
           verified_by = v_actor,
           verified_at = v_now
     where id = v_enc.id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'VN นี้ถูกผูกกับรายการอื่นอยู่แล้ว');
  end;

  update app.registration_binding_session
     set active = false, state = 'BOUND'
   where id = v_sess.id;

  perform app_private.log_encounter_event(
    v_enc.id, 'registration_bound', v_actor, 'registration_binding_session', v_sess.id,
    v_enc.registration_status::text, 'bound', 'ws=' || v_ws
  );

  v_res := jsonb_build_object(
    'ok', true,
    'outcome', 'BOUND',
    'encounter_id', v_enc.id,
    'patient_id', v_patient_id,
    'his_hn', v_hn,
    'his_vn', v_vn,
    'arrived_at', v_enc.arrived_at
  );
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values (v_key, v_actor, v_res) on conflict do nothing;
  return v_res;
end;
$$;

-- ============================================================
-- RPC 5: authorized correction with mandatory reason + audit
-- ============================================================
create or replace function app.registration_correct(
  p_encounter_id uuid,
  p_raw_hn text,
  p_new_his_vn text,
  p_reason text
)
returns jsonb
language plpgsql
as $$
declare
  v_hn text := app_private.registration_normalize_hn(p_raw_hn);
  v_vn text := nullif(btrim(coalesce(p_new_his_vn, '')), '');
  v_reason text := btrim(coalesce(p_reason, ''));
  v_enc app.encounter;
  v_his_v app.his_visit;
  v_his_p app.his_patient;
  v_patient_id uuid;
  v_old_vn text;
  v_actor uuid := app_private.current_actor_id();
begin
  if v_reason = '' then
    raise exception 'correction reason is required' using errcode = '22023';
  end if;
  if v_vn is null or v_hn = '' then
    raise exception 'valid HN and VN are required' using errcode = '22023';
  end if;

  select * into v_enc from app.encounter where id = p_encounter_id for update;
  if v_enc.id is null then
    raise exception 'Encounter not found' using errcode = 'P0002';
  end if;

  select * into v_his_v from app.his_visit where vn = v_vn and hn = v_hn;
  if v_his_v.vn is null then
    return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'ไม่พบ VN ใหม่ใน HIS mirror');
  end if;

  select * into v_his_p from app.his_patient where hn = v_hn;
  insert into app.patient (hn, display_name, birthdate, sex)
  values (
    v_hn,
    coalesce(nullif(btrim(concat_ws(' ', v_his_p.title, v_his_p.first_name, v_his_p.last_name)), ''), 'HN ' || v_hn),
    v_his_p.birthdate,
    coalesce(v_his_p.sex, 'unknown')
  )
  on conflict (hn) do update set updated_at = now()
  returning id into v_patient_id;

  v_old_vn := v_enc.his_visit_number;

  begin
    update app.encounter
       set patient_id = v_patient_id,
           his_visit_number = v_vn,
           pending_hn = null,
           registration_status = 'bound',
           verified_by = v_actor,
           verified_at = clock_timestamp()
     where id = v_enc.id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'VN ใหม่ถูกผูกกับรายการอื่นอยู่แล้ว');
  end;

  perform app_private.log_encounter_event(
    v_enc.id, 'registration_corrected', v_actor, 'encounter', v_enc.id,
    coalesce(v_old_vn, 'none'), v_vn, v_reason
  );

  return jsonb_build_object(
    'ok', true, 'outcome', 'CORRECTED',
    'encounter_id', v_enc.id, 'old_vn', v_old_vn, 'new_vn', v_vn, 'arrived_at', v_enc.arrived_at
  );
end;
$$;
