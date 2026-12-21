-- NYFlow Link - ER Departure / Discharge + Automatic NFC Card Return
-- Records departed_at and disposition, closes encounter, and releases the NFC card back to available.

begin;

alter table app.encounter
  add column if not exists departed_at timestamptz,
  add column if not exists disposition text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'encounter_disposition_check'
       and conrelid = 'app.encounter'::regclass
  ) then
    alter table app.encounter
      add constraint encounter_disposition_check
      check (disposition is null or disposition in ('discharge', 'admit', 'refer', 'opd', 'lwbs', 'dead', 'other'));
  end if;
end $$;

create or replace function app.triage_depart_by_card(
  p_workstation_id text,
  p_card_uid text,
  p_disposition text,
  p_expected_encounter_id uuid,
  p_note text default null,
  p_idempotency_key text default null
)
returns jsonb language plpgsql as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_disp text := lower(btrim(coalesce(p_disposition, '')));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_key text := coalesce(nullif(btrim(coalesce(p_idempotency_key, '')), ''), gen_random_uuid()::text);
  v_hash text := md5(jsonb_build_array('depart', app_private.nfc_normalize_uid(p_card_uid), v_disp, p_expected_encounter_id, v_note)::text);
  v_cached jsonb;
  v_card app.nfc_card%rowtype;
  v_asgn app.nfc_assignment%rowtype;
  v_enc app.encounter%rowtype;
  v_now timestamptz := clock_timestamp();
  v_los_min int;
  v_actor uuid := app_private.current_actor_id();
  v_resp jsonb;
begin
  if v_ws = '' then
    return app_private.triage_fail('BAD_REQUEST', 'ต้องระบุ workstation_id');
  end if;
  if v_disp not in ('discharge', 'admit', 'refer', 'opd', 'lwbs', 'dead', 'other') then
    return app_private.triage_fail('BAD_REQUEST', 'ประเภทการจำหน่ายไม่ถูกต้อง');
  end if;

  v_cached := app_private.triage_idempotent_reply(v_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_card
    from app.nfc_card
   where uid = app_private.nfc_normalize_uid(p_card_uid)
     for update;
  if v_card.id is null then
    return app_private.triage_fail('UNKNOWN_CARD', 'ไม่พบบัตรนี้ในทะเบียน');
  end if;

  select a.* into v_asgn
    from app.nfc_assignment a
   where a.card_id = v_card.id
     and upper_inf(a.period)
     for update;
  if v_asgn.id is null then
    return app_private.triage_fail('CARD_FREE', 'บัตรนี้ว่างอยู่แล้ว ไม่มีรายการที่ต้องจำหน่าย');
  end if;

  select * into v_enc
    from app.encounter
   where id = v_asgn.encounter_id
     for update;

  if v_enc.id is distinct from p_expected_encounter_id then
    return app_private.triage_fail('STALE', 'ข้อมูลบัตรเปลี่ยนไปแล้ว กรุณาแตะบัตรใหม่',
      jsonb_build_object('card', app.triage_card_context(p_card_uid)));
  end if;

  if v_enc.status <> 'open' then
    return app_private.triage_fail('ALREADY_CLOSED', 'รายการนี้ถูกจำหน่ายไปแล้ว');
  end if;

  -- Close active card assignment so the card immediately becomes available for reuse
  update app.nfc_assignment
     set period = tstzrange(lower(period), v_now, '[)')
   where id = v_asgn.id;

  -- Cancel any open registration binding session for this encounter
  update app.registration_binding_session
     set active = false,
         state = case when state = 'CARD_DETECTED' then 'CANCELLED' else state end
   where encounter_id = v_enc.id
     and active;

  -- Close encounter and record departure time & disposition
  update app.encounter
     set status = 'closed',
         departed_at = v_now,
         disposition = v_disp
   where id = v_enc.id;

  v_los_min := greatest(0, round(extract(epoch from (v_now - v_enc.arrived_at)) / 60.0)::int);

  perform app_private.log_encounter_event(
    v_enc.id,
    'er_departed',
    v_actor,
    'encounter',
    v_enc.id,
    v_enc.current_acuity,
    v_disp,
    'ws=' || v_ws || ' · card=' || v_card.label || ' · los=' || v_los_min || 'm' || coalesce(' · ' || v_note, '')
  );

  v_resp := jsonb_build_object(
    'ok', true,
    'outcome', 'DEPARTED',
    'encounter_id', v_enc.id,
    'card_label', v_card.label,
    'disposition', v_disp,
    'arrived_at', v_enc.arrived_at,
    'departed_at', v_now,
    'er_los_minutes', v_los_min,
    'registration_status', v_enc.registration_status,
    'request_hash', v_hash
  );

  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || v_key, v_actor, v_resp)
  on conflict (idempotency_key) do nothing;

  return v_resp;
end;
$$;

-- Include status, departed_at, disposition in recent triage list (still zero PII)
create or replace function app.triage_recent(p_limit int default 15)
returns jsonb language sql stable as $$
  with latest as (
    select t.*, e.temp_code, e.bed_label, e.registration_status, e.status, e.arrived_at,
           e.departed_at, e.disposition,
           (select c.label from app.nfc_assignment a join app.nfc_card c on c.id = a.card_id
             where a.encounter_id = e.id order by lower(a.period) desc limit 1) as card_label,
           (select count(*) from app.triage_record x where x.encounter_id = e.id) as times
      from (select distinct on (encounter_id) * from app.triage_record order by encounter_id, seq desc) t
      join app.encounter e on e.id = t.encounter_id
     where e.merged_into is null
  ), item as (
    select seq, (card_label is null and status = 'open') as waiting, jsonb_build_object(
      'encounter_id', encounter_id, 'esi', esi, 'previous_acuity', previous_acuity, 'triaged_at', triaged_at,
      'time_quality', time_quality, 'reason', reason, 'times', times, 'card_label', card_label,
      'temp_code', temp_code, 'bed_label', bed_label, 'registration_status', registration_status,
      'status', status, 'departed_at', departed_at, 'disposition', disposition) as j
    from latest
  )
  select jsonb_build_object(
    'ok', true,
    'waiting_card', coalesce((select jsonb_agg(j order by seq) from item where waiting), '[]'::jsonb),
    'recent', coalesce((select jsonb_agg(j order by seq desc)
                          from (select * from item order by seq desc limit least(greatest(p_limit, 1), 50)) r), '[]'::jsonb)
  );
$$;

commit;
