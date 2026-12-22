-- ER visits opened recently in HIS that no NYFlow card is bound to yet.
-- Lets the ER nurse pick HN/VN from a short list instead of scanning the queue slip.
-- Reads only the local his_visit cache (filled from HiWin ovst, Zero-PII).

create or replace function app.er_recent_unbound_visits(p_minutes int default 120)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'ok', true,
    'minutes', least(greatest(coalesce(p_minutes, 120), 15), 720),
    'visits', coalesce((
      select jsonb_agg(jsonb_build_object(
               'vn', v.vn,
               'hn', v.hn,
               'registered_at', v.registered_at,
               'display_name', coalesce(nullif(btrim(concat_ws(' ', p.title, p.first_name, p.last_name)), ''), 'ไม่ระบุชื่อ')
             ) order by v.registered_at desc, v.vn desc)
        from (
          select *
            from app.his_visit
           where visit_type = 'ER'
             and registered_at >= now() - make_interval(mins => least(greatest(coalesce(p_minutes, 120), 15), 720))
             and registered_at <= now() + interval '5 minutes'
             and not exists (select 1 from app.encounter e where e.his_visit_number = his_visit.vn)
           order by registered_at desc, vn desc
           limit 20
        ) v
        left join app.his_patient p on p.hn = v.hn
    ), '[]'::jsonb)
  );
$$;
