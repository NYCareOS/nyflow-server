-- NYFlow Link - ER Delay Reason (LOS >= 2h) & Zero-PII Shift Summary
-- Records delay_reason when ER LOS >= 120 minutes and provides aggregate shift summary RPC.

begin;

alter table app.encounter
  add column if not exists delay_reason text,
  add column if not exists delay_note text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'encounter_delay_reason_check'
       and conrelid = 'app.encounter'::regclass
  ) then
    alter table app.encounter
      add constraint encounter_delay_reason_check
      check (
        delay_reason is null or delay_reason in (
          'wait_doctor', 'wait_lab_xray', 'wait_observe', 'wait_bed',
          'wait_refer', 'wait_pharmacy', 'wait_relative', 'other'
        )
      );
  end if;
end $$;

drop function if exists app.triage_depart_by_card(text, text, text, uuid, text, text);

create or replace function app.triage_depart_by_card(
  p_workstation_id text,
  p_card_uid text,
  p_disposition text,
  p_expected_encounter_id uuid,
  p_note text default null,
  p_idempotency_key text default null,
  p_delay_reason text default null
)
returns jsonb language plpgsql as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_disp text := lower(btrim(coalesce(p_disposition, '')));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_delay text := nullif(lower(btrim(coalesce(p_delay_reason, ''))), '');
  v_key text := coalesce(nullif(btrim(coalesce(p_idempotency_key, '')), ''), gen_random_uuid()::text);
  v_hash text := md5(jsonb_build_array('depart', app_private.nfc_normalize_uid(p_card_uid), v_disp, p_expected_encounter_id, v_note, v_delay)::text);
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
  if v_delay is not null and v_delay not in (
    'wait_doctor', 'wait_lab_xray', 'wait_observe', 'wait_bed',
    'wait_refer', 'wait_pharmacy', 'wait_relative', 'other'
  ) then
    return app_private.triage_fail('BAD_REQUEST', 'สาเหตุความล่าช้าไม่ถูกต้อง');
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

  v_los_min := greatest(0, round(extract(epoch from (v_now - v_enc.arrived_at)) / 60.0)::int);

  if v_los_min >= 120 and v_delay is null then
    return app_private.triage_fail(
      'DELAY_REASON_REQUIRED',
      'ผู้ป่วยอยู่ใน ER เกิน 2 ชั่วโมง (' || v_los_min || ' นาที) กรุณาเลือกสาเหตุที่ช้าก่อนจำหน่าย',
      jsonb_build_object('er_los_minutes', v_los_min)
    );
  end if;

  update app.nfc_assignment
     set period = tstzrange(lower(period), v_now, '[)')
   where id = v_asgn.id;

  update app.registration_binding_session
     set active = false,
         state = case when state = 'CARD_DETECTED' then 'CANCELLED' else state end
   where encounter_id = v_enc.id
     and active;

  update app.encounter
     set status = 'closed',
         departed_at = v_now,
         disposition = v_disp,
         delay_reason = v_delay,
         delay_note = v_note
   where id = v_enc.id;

  perform app_private.log_encounter_event(
    v_enc.id,
    'er_departed',
    v_actor,
    'encounter',
    v_enc.id,
    v_enc.current_acuity,
    v_disp,
    'ws=' || v_ws || ' · card=' || v_card.label || ' · los=' || v_los_min || 'm'
      || coalesce(' · delay=' || v_delay, '')
      || coalesce(' · ' || v_note, '')
  );

  v_resp := jsonb_build_object(
    'ok', true,
    'outcome', 'DEPARTED',
    'encounter_id', v_enc.id,
    'card_label', v_card.label,
    'disposition', v_disp,
    'delay_reason', v_delay,
    'delay_note', v_note,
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

create or replace function app.er_shift_summary(
  p_date date default (now() at time zone 'Asia/Bangkok')::date,
  p_shift text default 'all'
)
returns jsonb language plpgsql stable as $$
declare
  v_date date := coalesce(p_date, (now() at time zone 'Asia/Bangkok')::date);
  v_shift text := lower(btrim(coalesce(p_shift, 'all')));
  v_start timestamptz;
  v_end timestamptz;
  v_result jsonb;
begin
  if v_shift = 'morning' then
    v_start := (v_date::timestamp + interval '8 hours') at time zone 'Asia/Bangkok';
    v_end := (v_date::timestamp + interval '16 hours') at time zone 'Asia/Bangkok';
  elsif v_shift = 'afternoon' then
    v_start := (v_date::timestamp + interval '16 hours') at time zone 'Asia/Bangkok';
    v_end := (v_date::timestamp + interval '24 hours') at time zone 'Asia/Bangkok';
  elsif v_shift = 'night' then
    v_start := (v_date::timestamp) at time zone 'Asia/Bangkok';
    v_end := (v_date::timestamp + interval '8 hours') at time zone 'Asia/Bangkok';
  else
    v_shift := 'all';
    v_start := (v_date::timestamp) at time zone 'Asia/Bangkok';
    v_end := (v_date::timestamp + interval '24 hours') at time zone 'Asia/Bangkok';
  end if;

  with base as (
    select
      e.id,
      e.status,
      e.current_acuity,
      e.registration_status,
      e.arrived_at,
      e.departed_at,
      e.disposition,
      e.delay_reason,
      case
        when e.departed_at is not null then greatest(0, round(extract(epoch from (e.departed_at - e.arrived_at)) / 60.0)::int)
        else null
      end as los_min,
      case
        when e.status = 'open' then greatest(0, round(extract(epoch from (clock_timestamp() - e.arrived_at)) / 60.0)::int)
        else null
      end as open_min
    from app.encounter e
    where e.current_location = 'er'
      and e.merged_into is null
      and e.arrived_at >= v_start
      and e.arrived_at < v_end
  ),
  delay_agg as (
    select delay_reason as code, count(*)::int as count
      from base
     where delay_reason is not null
     group by delay_reason
     order by count(*) desc, delay_reason asc
  )
  select jsonb_build_object(
    'ok', true,
    'date', v_date,
    'shift', v_shift,
    'window_start', v_start,
    'window_end', v_end,
    'counts', jsonb_build_object(
      'total', (select count(*)::int from base),
      'closed', (select count(*)::int from base where status = 'closed'),
      'open', (select count(*)::int from base where status = 'open'),
      'bound', (select count(*)::int from base where registration_status = 'bound'),
      'pending_bind', (select count(*)::int from base where registration_status <> 'bound')
    ),
    'by_esi', jsonb_build_object(
      'ESI-1', (select count(*)::int from base where current_acuity = 'ESI-1'),
      'ESI-2', (select count(*)::int from base where current_acuity = 'ESI-2'),
      'ESI-3', (select count(*)::int from base where current_acuity = 'ESI-3'),
      'ESI-4', (select count(*)::int from base where current_acuity = 'ESI-4'),
      'ESI-5', (select count(*)::int from base where current_acuity = 'ESI-5'),
      'unassigned', (select count(*)::int from base where current_acuity is null)
    ),
    'by_disposition', jsonb_build_object(
      'discharge', (select count(*)::int from base where disposition = 'discharge'),
      'admit', (select count(*)::int from base where disposition = 'admit'),
      'refer', (select count(*)::int from base where disposition = 'refer'),
      'opd', (select count(*)::int from base where disposition = 'opd'),
      'lwbs', (select count(*)::int from base where disposition = 'lwbs'),
      'dead', (select count(*)::int from base where disposition = 'dead'),
      'other', (select count(*)::int from base where disposition = 'other')
    ),
    'los', jsonb_build_object(
      'completed_count', (select count(*)::int from base where los_min is not null),
      'median_min', (select round(percentile_cont(0.5) within group (order by los_min))::int from base where los_min is not null),
      'avg_min', (select round(avg(los_min))::int from base where los_min is not null),
      'max_min', (select max(los_min)::int from base where los_min is not null),
      'over_2h_count', (select count(*)::int from base where los_min >= 120),
      'open_over_2h_count', (select count(*)::int from base where open_min >= 120)
    ),
    'delay_reasons', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'count', count)) from delay_agg), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

commit;
