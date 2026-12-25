-- NYFlow Link - ส่งมาจาก (มาเอง, OPD, หน่วยอื่น, รพ.อื่น)
-- ช่องไม่บังคับที่หน้าคัดกรอง ER เพราะผู้ป่วยที่ OPD ส่งเข้า ER ยังเป็น Visit ของ OPD ใน HiWin จึงนับจาก HiWin ไม่ได้
-- เพิ่มคอลัมน์ที่ว่างได้ ไม่เติมค่าให้รายการเก่า รันซ้ำได้ ไม่อ่านหรือเขียน HIWIN

begin;

alter table app.encounter add column if not exists origin text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'encounter_origin_check' and conrelid = 'app.encounter'::regclass) then
    alter table app.encounter add constraint encounter_origin_check
      check (origin is null or origin in ('walk_in', 'opd', 'other_unit', 'other_hospital'));
  end if;
end $$;

-- เหมือน 13 เพิ่ม origin
create or replace function app_private.triage_encounter_json(p_encounter_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', e.id,
    'arrived_at', e.arrived_at,
    'arrived_time_quality', e.arrived_time_quality,
    'current_location', e.current_location,
    'current_acuity', e.current_acuity,
    -- เลขลำดับการคัดกรองล่าสุด: ESI 3 -> 2 -> 3 ค่าเหมือนเดิมแต่เลขนี้ไม่เหมือนเดิม
    'revision', (select max(t.seq) from app.triage_record t where t.encounter_id = e.id),
    'registration_status', e.registration_status,
    'temp_code', e.temp_code,
    'bed_label', e.bed_label,
    'origin', e.origin,
    -- เปิดค้างเกิน 12 ชั่วโมง: บัตรอาจยังไม่ถูกคืนจากผู้ป่วยรายก่อน
    'is_old', e.arrived_at < clock_timestamp() - interval '12 hours',
    'is_other_location', e.current_location not in ('er', 'triage'),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
               'esi', t.esi, 'previous_acuity', t.previous_acuity, 'triaged_at', t.triaged_at,
               'time_quality', t.time_quality, 'reason', t.reason,
               'recorded_by', app_private.staff_name(t.actor_id)) order by t.seq desc)
        from app.triage_record t where t.encounter_id = e.id), '[]'::jsonb)
  )
  from app.encounter e where e.id = p_encounter_id;
$$;

-- เหมือน 12 เพิ่ม origin
create or replace function app.er_open_cases()
returns jsonb language sql stable as $$
  select jsonb_build_object('ok', true, 'cases', coalesce(jsonb_agg(jsonb_build_object(
      'encounter_id', e.id, 'arrived_at', e.arrived_at, 'esi', t.esi, 'triaged_at', t.triaged_at,
      'previous_acuity', t.previous_acuity, 'time_quality', t.time_quality, 'reason', t.reason,
      'times', (select count(*) from app.triage_record x where x.encounter_id = e.id),
      'card_label', c.label, 'card_active', c.active, 'card_level', c.esi_level, 'temp_code', e.temp_code, 'bed_label', e.bed_label, 'origin', e.origin,
      'registration_status', e.registration_status, 'status', e.status,
      'is_old', e.arrived_at < clock_timestamp() - interval '12 hours'
    ) order by (c.label is null) desc, e.arrived_at desc), '[]'::jsonb))
    from app.encounter e
    left join lateral (select * from app.triage_record x where x.encounter_id = e.id order by x.seq desc limit 1) t on true
    left join lateral app_private.er_current_card(e.id) c on true
   where e.status = 'open' and e.merged_into is null and e.current_location in ('er', 'triage');
$$;

-- เหมือน 06 เพิ่ม by_origin; วันที่ลบข้อมูลไปแล้วก่อนมีช่องนี้จะไม่มี by_origin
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
      e.origin,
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
    'by_origin', jsonb_build_object(
      'walk_in', (select count(*)::int from base where origin = 'walk_in'),
      'opd', (select count(*)::int from base where origin = 'opd'),
      'other_unit', (select count(*)::int from base where origin = 'other_unit'),
      'other_hospital', (select count(*)::int from base where origin = 'other_hospital'),
      'unspecified', (select count(*)::int from base where origin is null)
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

-- เลือก แก้ หรือล้าง (null) ที่มาของเคสที่ยังอยู่ใน ER ทุกครั้งที่เปลี่ยนมีประวัติว่าใครเปลี่ยนจากอะไรเป็นอะไร
create or replace function app.er_set_origin(p_workstation_id text, p_encounter_id uuid, p_origin text)
returns jsonb language plpgsql as $$
declare
  v_enc app.encounter;
begin
  select * into v_enc from app.encounter where id = p_encounter_id for update;
  if v_enc.id is null then
    return app_private.triage_fail('NOT_FOUND', 'ไม่พบเคสนี้');
  end if;
  if v_enc.status <> 'open' or v_enc.merged_into is not null then
    return app_private.triage_fail('CLOSED_VISIT', 'เคสนี้ปิดไปแล้ว ยังไม่ได้บันทึกว่าส่งมาจากไหน');
  end if;
  if v_enc.current_location not in ('er', 'triage') then
    return app_private.triage_fail('NOT_IN_ER', 'เคสนี้ไม่ได้อยู่ที่ ER ยังไม่ได้บันทึกว่าส่งมาจากไหน');
  end if;
  if v_enc.origin is distinct from p_origin then
    update app.encounter set origin = p_origin where id = v_enc.id;
    perform app_private.log_encounter_event(v_enc.id, 'er_origin_set', app_private.current_actor_id(), 'encounter', v_enc.id,
      v_enc.origin, p_origin, 'ws=' || btrim(p_workstation_id));
  end if;
  return jsonb_build_object('ok', true, 'outcome', 'ORIGIN_SET', 'encounter_id', v_enc.id, 'origin', p_origin);
end;
$$;

-- เลือกที่มาไว้ก่อนกด ESI: บันทึกในรายการเดียวกับ ESI ไม่ทับค่าที่มีคนเลือกไว้แล้ว และคำขอเดิมที่ส่งซ้ำไม่แก้ซ้ำ
create or replace function app.er_origin_guard(p_res jsonb, p_origin text, p_workstation_id text)
returns jsonb language plpgsql as $$
declare
  v_id uuid := (p_res->>'encounter_id')::uuid;
begin
  if p_origin is null or not (p_res->>'ok')::boolean or coalesce((p_res->>'replayed')::boolean, false) then
    return p_res;
  end if;
  update app.encounter set origin = p_origin where id = v_id and origin is null;
  if found then
    perform app_private.log_encounter_event(v_id, 'er_origin_set', app_private.current_actor_id(), 'encounter', v_id,
      null, p_origin, 'ws=' || btrim(p_workstation_id));
  end if;
  return p_res || jsonb_build_object('encounter', app_private.triage_encounter_json(v_id));
end;
$$;

-- รวมเคสไม่มีบัตรเข้ากับรายการของบัตร: ที่มาที่เลือกไว้ต้องตามไปด้วย ไม่ทับค่าที่รายการปลายทางมีอยู่
create or replace function app_private.carry_origin_on_merge()
returns trigger language plpgsql as $$
begin
  update app.encounter set origin = new.origin where id = new.merged_into and origin is null;
  if found then
    perform app_private.log_encounter_event(new.merged_into, 'er_origin_set', app_private.current_actor_id(), 'encounter', new.id,
      null, new.origin, 'merged');
  end if;
  return null;
end;
$$;
drop trigger if exists encounter_carry_origin on app.encounter;
create trigger encounter_carry_origin after update of merged_into on app.encounter
  for each row when (new.merged_into is not null and old.merged_into is null and new.origin is not null)
  execute function app_private.carry_origin_on_merge();

commit;
