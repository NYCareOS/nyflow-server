-- NYFlow Link - รายงานสรุป ER รายสัปดาห์ เดือน ไตรมาส และปี
-- ก่อนลบรายละเอียดตามกำหนด เก็บ "เวลาอยู่ใน ER" ของแต่ละเวรและระดับ ESI เป็นตัวเลขนาทีเรียงกัน ไม่มี HN/VN ชื่อ หรือเวลามาถึง
-- เพื่อให้คำนวณมัธยฐานของช่วงยาวได้ตรง (มัธยฐานของหลายวันคำนวณจากมัธยฐานรายวันไม่ได้)

begin;

alter table app.er_daily_summary add column if not exists los_minutes jsonb; -- null = วันที่ลบไปก่อนมีช่องนี้

create index if not exists encounter_er_arrived_idx on app.encounter (arrived_at)
  where current_location = 'er' and merged_into is null;

-- เงื่อนไขเคสและการปัดนาทีต้องตรงกับ app.er_shift_summary
create or replace function app.er_day_los(p_day date)
returns jsonb language sql stable as $$
  with v as (
    select case when extract(hour from e.arrived_at at time zone 'Asia/Bangkok') < 8 then 'night'
                when extract(hour from e.arrived_at at time zone 'Asia/Bangkok') < 16 then 'morning'
                else 'afternoon' end as shift,
           coalesce(e.current_acuity, 'unassigned') as esi,
           greatest(0, round(extract(epoch from (e.departed_at - e.arrived_at)) / 60.0)::int) as m
      from app.encounter e
     where e.current_location = 'er' and e.merged_into is null and e.departed_at is not null
       and e.arrived_at >= (p_day::timestamp at time zone 'Asia/Bangkok')
       and e.arrived_at < ((p_day + 1)::timestamp at time zone 'Asia/Bangkok')
  ), by_esi as (
    select shift, esi, jsonb_agg(m order by m) as minutes from v group by shift, esi
  ), by_shift as (
    select shift, jsonb_object_agg(esi, minutes) as minutes from by_esi group by shift
  )
  select coalesce(jsonb_object_agg(shift, minutes), '{}'::jsonb) from by_shift;
$$;

-- เวลาอยู่ใน ER ของวันเดียว ใช้กับหน้าสรุปเวรรายวัน (minutes = null คือวันที่ลบไปก่อนมีช่องนี้)
create or replace function app.er_los_minutes(p_day date)
returns jsonb language sql stable as $$
  select jsonb_build_object('ok', true, 'minutes',
    case when exists (select 1 from app.er_daily_summary s where s.day = p_day)
         then (select s.los_minutes from app.er_daily_summary s where s.day = p_day)
         else app.er_day_los(p_day) end);
$$;

-- purge_expired บันทึกสรุปรายวันก่อนลบเคส จึงเติมช่องนี้ตอนบันทึก โดยไม่ต้องแก้งานลบ
create or replace function app_private.er_daily_summary_los()
returns trigger language plpgsql as $$
begin
  new.los_minutes := coalesce(new.los_minutes, app.er_day_los(new.day));
  return new;
end;
$$;

drop trigger if exists er_daily_summary_los on app.er_daily_summary;
create trigger er_daily_summary_los before insert on app.er_daily_summary
  for each row execute function app_private.er_daily_summary_los();

-- หนึ่งรายการต่อวันที่มีเคส แยกสามเวร วันที่ลบรายละเอียดแล้วใช้สรุปที่บันทึกไว้
create or replace function app.er_period_days(p_from date, p_to date)
returns jsonb language sql stable as $$
  with days as (
    select s.day, s.los_minutes, true as saved
      from app.er_daily_summary s
     where s.day between p_from and p_to
    union all
    select d.day, app.er_day_los(d.day), false
      from (select distinct (e.arrived_at at time zone 'Asia/Bangkok')::date as day
              from app.encounter e
             where e.current_location = 'er' and e.merged_into is null
               and e.arrived_at >= (p_from::timestamp at time zone 'Asia/Bangkok')
               and e.arrived_at < ((p_to + 1)::timestamp at time zone 'Asia/Bangkok')) d
     where not exists (select 1 from app.er_daily_summary s where s.day = d.day)
  )
  select jsonb_build_object('ok', true, 'days', coalesce(jsonb_agg(jsonb_build_object(
    'day', day,
    'los_minutes', los_minutes,
    'night', app.er_summary(day, 'night'),
    'morning', app.er_summary(day, 'morning'),
    'afternoon', app.er_summary(day, 'afternoon')) order by day), '[]'::jsonb))
  from days;
$$;

commit;
