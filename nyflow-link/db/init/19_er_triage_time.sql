-- NYFlow Link - เวลาคัดแยก ER นับจากลงทะเบียนใน HiWin ถึงบันทึก ESI ครั้งแรก
-- encounter.arrived_at ใช้ไม่ได้ เพราะเปิดเคสตอนบันทึก ESI จึงเท่ากับเวลาคัดแยกเสมอ
-- รายที่คัดแยกก่อนลงทะเบียนนับเป็น 0 นาที รายที่ลงทะเบียนที่จุดอื่นก่อนส่งมา ER ไม่นำมาคิดเวลา
-- ก่อนลบรายละเอียดตามกำหนด เก็บเป็นตัวเลขนาทีเรียงกัน ไม่มี HN/VN ชื่อ หรือเวลาจริง

begin;

alter table app.er_daily_summary add column if not exists triage_minutes jsonb; -- null = วันที่ลบไปก่อนมีช่องนี้

-- state: ok = วัดได้, before = คัดแยกก่อนลงทะเบียน (0 นาที), elsewhere = ลงทะเบียนที่จุดอื่น,
--        none = ยังไม่ผูก VN ยังไม่คัดแยก หรือห่างกันเกิน 8 ชม.
create or replace function app.er_triage_wait(p_from timestamptz, p_to timestamptz)
returns table (encounter_id uuid, state text, minutes int) language sql stable as $$
  select e.id, s.state, case s.state when 'ok' then g.m when 'before' then 0 end
    from app.encounter e
    left join app.his_visit v on v.vn = e.his_visit_number
    left join lateral (
      select r.triaged_at from app.triage_record r where r.encounter_id = e.id order by r.seq limit 1
    ) t on true
    cross join lateral (select extract(epoch from (t.triaged_at - v.registered_at)) as sec) d
    cross join lateral (select round(d.sec / 60.0)::int as m) g
    cross join lateral (select case when d.sec is null then 'none'
                                    when v.visit_type <> 'ER' then 'elsewhere'
                                    when d.sec < 0 then 'before'
                                    when g.m > 480 then 'none'
                                    else 'ok' end as state) s
   where e.merged_into is null and e.arrived_at >= p_from and e.arrived_at < p_to;
$$;

-- เงื่อนไขเคส เวร และระดับ ESI ต้องตรงกับ app.er_day_los
create or replace function app.er_day_triage(p_day date)
returns jsonb language sql stable as $$
  with v as (
    select case when extract(hour from e.arrived_at at time zone 'Asia/Bangkok') < 8 then 'night'
                when extract(hour from e.arrived_at at time zone 'Asia/Bangkok') < 16 then 'morning'
                else 'afternoon' end as shift,
           coalesce(e.current_acuity, 'unassigned') as esi, w.state, w.minutes
      from app.er_triage_wait(p_day::timestamp at time zone 'Asia/Bangkok', (p_day + 1)::timestamp at time zone 'Asia/Bangkok') w
      join app.encounter e on e.id = w.encounter_id
     where e.current_location = 'er'
  ), by_esi as (
    select shift, esi, jsonb_build_object(
             'minutes', coalesce(jsonb_agg(minutes order by minutes) filter (where minutes is not null), '[]'::jsonb),
             'before', count(*) filter (where state = 'before'),
             'elsewhere', count(*) filter (where state = 'elsewhere')) as cell
      from v group by shift, esi
  ), by_shift as (
    select shift, jsonb_object_agg(esi, cell) as cells from by_esi group by shift
  )
  select coalesce(jsonb_object_agg(shift, cells), '{}'::jsonb) from by_shift;
$$;

create or replace function app.er_los_minutes(p_day date)
returns jsonb language sql stable as $$
  select coalesce(
    (select jsonb_build_object('ok', true, 'minutes', s.los_minutes, 'triage', s.triage_minutes)
       from app.er_daily_summary s where s.day = p_day),
    jsonb_build_object('ok', true, 'minutes', app.er_day_los(p_day), 'triage', app.er_day_triage(p_day)));
$$;

create or replace function app_private.er_daily_summary_los()
returns trigger language plpgsql as $$
begin
  new.los_minutes := coalesce(new.los_minutes, app.er_day_los(new.day));
  new.triage_minutes := coalesce(new.triage_minutes, app.er_day_triage(new.day));
  return new;
end;
$$;

create or replace function app.er_period_days(p_from date, p_to date)
returns jsonb language sql stable as $$
  with days as (
    select s.day, s.los_minutes, s.triage_minutes
      from app.er_daily_summary s
     where s.day between p_from and p_to
    union all
    select d.day, app.er_day_los(d.day), app.er_day_triage(d.day)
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
    'triage_minutes', triage_minutes,
    'night', app.er_summary(day, 'night'),
    'morning', app.er_summary(day, 'morning'),
    'afternoon', app.er_summary(day, 'afternoon')) order by day), '[]'::jsonb))
  from days;
$$;

commit;
