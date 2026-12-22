-- NYFlow Link - Data retention
-- ข้อมูลระบุตัวผู้ป่วย (HN/VN, การผูกบัตร, ประวัติคัดกรอง ER) เก็บ N วัน (ค่าเริ่มต้น 90 ตาม LINK_RETENTION_DAYS)
-- ก่อนลบ บันทึกสรุปรายวันแบบไม่มี HN (ผลของ app.er_shift_summary) ไว้ใน app.er_daily_summary ถาวร
-- link-app เรียก app_private.purge_expired() ทุก 6 ชั่วโมง; เรียกเองได้:
--   docker compose exec link-db psql -U nyflow -d nyflow -c "select app_private.purge_expired(90)"

begin;

create table if not exists app.er_daily_summary (
  day date primary key,                       -- วันตามเวลาไทย
  summary jsonb not null,                     -- {"all": ..., "morning": ..., "afternoon": ..., "night": ...} ไม่มี HN/VN
  saved_at timestamptz not null default clock_timestamp()
);

-- triage_record เพิ่มอย่างเดียว: ยอมให้ลบเฉพาะงานลบตามกำหนดใน transaction ที่ตั้ง nyflow.retention_purge
create or replace function app_private.triage_record_append_only()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and current_setting('nyflow.retention_purge', true) = 'on' then
    return old;
  end if;
  raise exception 'triage_record is append-only' using errcode = '55000';
end;
$$;

-- สรุปเวร: วันที่ลบรายละเอียดไปแล้วใช้สรุปที่บันทึกไว้
create or replace function app.er_summary(p_date date default null, p_shift text default 'all')
returns jsonb language sql stable as $$
  select coalesce(
    (select s.summary -> lower(btrim(coalesce(p_shift, 'all')))
       from app.er_daily_summary s
      where s.day = coalesce(p_date, (now() at time zone 'Asia/Bangkok')::date)),
    app.er_shift_summary(coalesce(p_date, (now() at time zone 'Asia/Bangkok')::date), p_shift)
  );
$$;

create or replace function app_private.purge_expired(p_days int default 90)
returns jsonb language plpgsql as $$
declare
  v_cutoff timestamptz;
  v_day date;
  v_counts jsonb := '{}'::jsonb;
  n bigint;
begin
  if p_days is null or p_days < 30 then
    raise exception 'retention days must be at least 30' using errcode = '22023';
  end if;
  -- ตัดที่เที่ยงคืนเวลาไทย เพื่อให้ลบทีละวันเต็ม
  v_cutoff := (((now() at time zone 'Asia/Bangkok')::date - p_days)::timestamp) at time zone 'Asia/Bangkok';

  -- 1) เก็บสรุปรายวันก่อนลบ (วันที่บันทึกแล้วไม่เขียนทับ)
  for v_day in
    select distinct (e.arrived_at at time zone 'Asia/Bangkok')::date
      from app.encounter e
     where e.arrived_at < v_cutoff
  loop
    insert into app.er_daily_summary (day, summary)
    values (v_day, jsonb_build_object(
      'all', app.er_shift_summary(v_day, 'all'),
      'morning', app.er_shift_summary(v_day, 'morning'),
      'afternoon', app.er_shift_summary(v_day, 'afternoon'),
      'night', app.er_shift_summary(v_day, 'night')))
    on conflict (day) do nothing;
  end loop;

  -- 2) เคสที่จะลบ: มาถึงก่อนจุดตัด ยกเว้นเคสที่เคสใหม่กว่ายังอ้างถึง (รวมเคส/คัดลอกผลคัดกรอง)
  create temp table if not exists purge_encounter (id uuid primary key) on commit drop;
  truncate purge_encounter;
  insert into purge_encounter select e.id from app.encounter e where e.arrived_at < v_cutoff;
  delete from purge_encounter p
   where exists (select 1 from app.encounter k
                  where k.merged_into = p.id
                    and k.id not in (select id from purge_encounter))
      or exists (select 1 from app.triage_record t
                   join app.triage_record s on s.id = t.source_record_id
                  where s.encounter_id = p.id
                    and t.encounter_id not in (select id from purge_encounter));

  perform set_config('nyflow.retention_purge', 'on', true);
  delete from app.registration_binding_session where encounter_id in (select id from purge_encounter);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('binding_sessions', n);
  delete from app.nfc_assignment where encounter_id in (select id from purge_encounter);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('card_assignments', n);
  delete from app.encounter_event where encounter_id in (select id from purge_encounter);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('encounter_events', n);
  delete from app.triage_record where encounter_id in (select id from purge_encounter);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('triage_records', n);
  delete from app.encounter where id in (select id from purge_encounter);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('encounters', n);
  perform set_config('nyflow.retention_purge', 'off', true);

  -- 3) ข้อมูลระบุตัวที่ไม่มีเคสอ้างถึงแล้ว
  delete from app.registration_idempotency where created_at < v_cutoff;
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('idempotency', n);
  delete from app.patient p
   where p.updated_at < v_cutoff
     and not exists (select 1 from app.encounter e where e.patient_id = p.id);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('patients', n);
  delete from app.his_visit v
   where v.registered_at < v_cutoff
     and not exists (select 1 from app.encounter e where e.his_visit_number = v.vn);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('his_visits', n);
  delete from app.his_patient h
   where h.updated_at < v_cutoff
     and not exists (select 1 from app.his_visit v where v.hn = h.hn);
  get diagnostics n = row_count; v_counts := v_counts || jsonb_build_object('his_patients', n);

  return jsonb_build_object('ok', true, 'days', p_days, 'cutoff', v_cutoff) || v_counts;
end;
$$;

commit;
