-- NYFlow Link - Staff login
-- เข้าใช้รายคนที่ ER: บัญชีเจ้าหน้าที่ รอบการใช้งาน และบันทึกการเข้าใช้ (แก้หรือลบไม่ได้)
-- PIN เก็บเฉพาะค่าแฮช (scrypt) และ token ของรอบการใช้งานเก็บเฉพาะค่าแฮช ดู app/staff.py

begin;

create table if not exists app.staff_account (
  staff_id uuid primary key references app.app_user(id),
  staff_code text not null unique check (staff_code ~ '^[0-9]{2,10}$'),
  is_supervisor boolean not null default false,
  pin_hash text not null,
  must_change boolean not null default true,       -- PIN ชั่วคราว: เจ้าตัวต้องตั้งใหม่ก่อนใช้งาน
  active boolean not null default true,            -- บัญชีปิดได้แต่ไม่ลบ เพราะประวัติคัดกรองอ้างถึง
  failed int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);

create table if not exists app.staff_session (
  token_hash text primary key,
  staff_id uuid not null references app.staff_account(staff_id),
  workstation_id text,
  ip text,
  created_at timestamptz not null default clock_timestamp(),
  last_seen_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index if not exists staff_session_staff_idx on app.staff_session (staff_id) where revoked_at is null;

create table if not exists app.staff_audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  event text not null,
  staff_id uuid references app.app_user(id),       -- เจ้าของบัญชีที่ถูกกระทำ
  by_staff_id uuid references app.app_user(id),    -- ผู้กระทำ (ว่าง = คำสั่งบนเซิร์ฟเวอร์ หรือไม่รู้ตัว)
  workstation_id text,
  ip text,
  note text
);

create or replace function app_private.staff_audit_append_only()
returns trigger language plpgsql as $$
begin
  raise exception 'staff_audit is append-only' using errcode = '55000';
end;
$$;
drop trigger if exists staff_audit_append_only on app.staff_audit;
create trigger staff_audit_append_only before update or delete on app.staff_audit
  for each row execute function app_private.staff_audit_append_only();
drop trigger if exists staff_audit_append_only_trunc on app.staff_audit;
create trigger staff_audit_append_only_trunc before truncate on app.staff_audit
  for each statement execute function app_private.staff_audit_append_only();

-- ชื่อผู้บันทึก: ว่างเมื่อบันทึกด้วยรหัสประจำจุดซึ่งไม่รู้ตัวบุคคล
create or replace function app_private.staff_name(p_id uuid)
returns text language sql stable as $$
  select u.display_name from app.staff_account s join app.app_user u on u.id = s.staff_id where s.staff_id = p_id;
$$;

-- เหมือน 03 เพิ่ม recorded_by
create or replace function app_private.triage_encounter_json(p_encounter_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', e.id,
    'arrived_at', e.arrived_at,
    'arrived_time_quality', e.arrived_time_quality,
    'current_location', e.current_location,
    'current_acuity', e.current_acuity,
    'registration_status', e.registration_status,
    'temp_code', e.temp_code,
    'bed_label', e.bed_label,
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

-- เหมือน 10 เพิ่ม recorded_by
create or replace function app.triage_recent(p_limit int default 15)
returns jsonb language sql stable as $$
  with latest as (
    select t.*, e.temp_code, e.bed_label, e.registration_status, e.status, e.arrived_at,
           e.departed_at, e.disposition,
           (select c.label from app.nfc_assignment a join app.nfc_card c on c.id = a.card_id
             where a.encounter_id = e.id and (e.status <> 'open' or upper_inf(a.period))
             order by lower(a.period) desc limit 1) as card_label,
           (select count(*) from app.triage_record x where x.encounter_id = e.id) as times
      from (select distinct on (encounter_id) * from app.triage_record order by encounter_id, seq desc) t
      join app.encounter e on e.id = t.encounter_id
     where e.merged_into is null
  ), item as (
    select seq, (card_label is null and status = 'open') as waiting, jsonb_build_object(
      'encounter_id', encounter_id, 'esi', esi, 'previous_acuity', previous_acuity, 'triaged_at', triaged_at,
      'time_quality', time_quality, 'reason', reason, 'times', times, 'card_label', card_label,
      'temp_code', temp_code, 'bed_label', bed_label, 'registration_status', registration_status,
      'status', status, 'departed_at', departed_at, 'disposition', disposition,
      'recorded_by', app_private.staff_name(actor_id)) as j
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
