-- NYFlow Link - สีบัตรตามระดับ ESI (1 แดง 2 ส้ม 3 เหลือง 4 เขียว 5 ขาว) และการเตือนเมื่อสีบัตรไม่ตรงกับ ESI ที่พยาบาลเลือก
-- บัตรไม่ตัดสิน ESI แทนคน: ระบบไม่บันทึกจากการแตะอย่างเดียว และไม่แก้ ESI ให้ตรงกับสีบัตร
-- บัตรที่ไม่ได้ตั้งสี (null) ทำงานเหมือนเดิมทุกอย่าง รันซ้ำได้ ไม่อ่านหรือเขียน HIWIN

begin;

alter table app.nfc_card add column if not exists esi_level smallint
  constraint nfc_card_esi_level_check check (esi_level between 1 and 5);

alter table app.nfc_card_event drop constraint if exists nfc_card_event_event_type_check;
alter table app.nfc_card_event add constraint nfc_card_event_event_type_check
  check (event_type in ('card_registered', 'card_renamed', 'card_disabled', 'card_enabled', 'card_level_set'));

create or replace function app_private.card_colour(p_level int)
returns text language sql immutable as $$
  select (array['แดง', 'ส้ม', 'เหลือง', 'เขียว', 'ขาว'])[p_level];
$$;

-- เหมือน 04 เพิ่ม card_level
create or replace function app_private.card_row_json(p_card_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', c.id,
    'uid', c.uid,
    'label', c.label,
    'card_level', c.esi_level,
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

-- เหมือน 04 เพิ่ม card_level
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
      c.esi_level as card_level,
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

-- เหมือน 03 เพิ่ม card_level
create or replace function app.triage_card_context(p_card_uid text)
returns jsonb language plpgsql stable as $$
declare
  v_card app.nfc_card;
  v_enc app.encounter;
begin
  select * into v_card from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid);
  if v_card.id is null then
    return app_private.triage_fail('UNKNOWN_CARD', 'บัตรนี้ยังไม่อยู่ในทะเบียน ใช้บัตรใบอื่นหรือบันทึกโดยไม่ใช้บัตร');
  end if;
  if not v_card.active then
    return app_private.triage_fail('INACTIVE_CARD', 'บัตรนี้ถูกปิดใช้งาน ใช้บัตรใบอื่นหรือบันทึกโดยไม่ใช้บัตร');
  end if;

  select e.* into v_enc
    from app.nfc_assignment a join app.encounter e on e.id = a.encounter_id
   where a.card_id = v_card.id and upper_inf(a.period);
  if v_enc.id is not null and v_enc.status <> 'open' then
    return app_private.triage_fail('CLOSED_VISIT', 'บัตรนี้ยังผูกกับรายการที่ปิดแล้ว ใช้บัตรใบอื่น',
                                   jsonb_build_object('card_label', v_card.label));
  end if;

  return jsonb_build_object(
    'ok', true, 'card_uid', v_card.uid, 'card_label', v_card.label, 'card_level', v_card.esi_level,
    'encounter', case when v_enc.id is null then null else app_private.triage_encounter_json(v_enc.id) end
  );
end;
$$;

-- เหมือน 10 เพิ่ม card_level
create or replace function app.er_open_cases()
returns jsonb language sql stable as $$
  select jsonb_build_object('ok', true, 'cases', coalesce(jsonb_agg(jsonb_build_object(
      'encounter_id', e.id, 'arrived_at', e.arrived_at, 'esi', t.esi, 'triaged_at', t.triaged_at,
      'previous_acuity', t.previous_acuity, 'time_quality', t.time_quality, 'reason', t.reason,
      'times', (select count(*) from app.triage_record x where x.encounter_id = e.id),
      'card_label', c.label, 'card_active', c.active, 'card_level', c.esi_level, 'temp_code', e.temp_code, 'bed_label', e.bed_label,
      'registration_status', e.registration_status, 'status', e.status,
      'is_old', e.arrived_at < clock_timestamp() - interval '12 hours'
    ) order by (c.label is null) desc, e.arrived_at desc), '[]'::jsonb))
    from app.encounter e
    left join lateral (select * from app.triage_record x where x.encounter_id = e.id order by x.seq desc limit 1) t on true
    left join lateral app_private.er_current_card(e.id) c on true
   where e.status = 'open' and e.merged_into is null and e.current_location in ('er', 'triage');
$$;

-- เหมือน 10 เพิ่ม card_level
create or replace function app.er_case_context(p_encounter_id uuid)
returns jsonb language plpgsql stable as $$
declare
  v_enc app.encounter;
  v_card app.nfc_card;
begin
  select * into v_enc from app.encounter where id = p_encounter_id;
  if v_enc.id is null then
    return app_private.triage_fail('NOT_FOUND', 'ไม่พบเคสนี้');
  end if;
  if v_enc.status <> 'open' or v_enc.merged_into is not null then
    return app_private.triage_fail('CLOSED_VISIT', 'เคสนี้ปิดไปแล้ว');
  end if;
  v_card := app_private.er_current_card(v_enc.id);
  return jsonb_build_object(
    'ok', true, 'by_case', true, 'card_uid', null,
    'has_card', v_card.id is not null, 'card_id', v_card.id, 'card_active', v_card.active,
    'card_label', coalesce(v_card.label, v_enc.temp_code, 'ไม่มีบัตร'),
    'card_level', v_card.esi_level,
    'hn', coalesce((select p.hn from app.patient p where p.id = v_enc.patient_id), v_enc.pending_hn),
    'vn', v_enc.his_visit_number,
    'encounter', app_private.triage_encounter_json(v_enc.id));
end;
$$;

-- ตั้งหรือแก้สีของบัตรในทะเบียน (null = ไม่ระบุสี)
create or replace function app.card_set_level(p_card_id uuid, p_level int)
returns jsonb language plpgsql as $$
declare
  v_card app.nfc_card;
begin
  if p_level is not null and p_level not between 1 and 5 then
    return jsonb_build_object('ok', false, 'outcome', 'INVALID_LEVEL', 'message', 'สีบัตรต้องเป็นระดับ 1-5');
  end if;
  select * into v_card from app.nfc_card where id = p_card_id for update;
  if v_card.id is null then
    return jsonb_build_object('ok', false, 'outcome', 'NOT_FOUND', 'message', 'ไม่พบบัตรในระบบ');
  end if;
  if v_card.esi_level is distinct from p_level then
    update app.nfc_card set esi_level = p_level where id = v_card.id;
    insert into app.nfc_card_event (card_id, event_type, actor_id, old_value, new_value)
    values (v_card.id, 'card_level_set', app_private.card_actor_id(), v_card.esi_level::text, p_level::text);
  end if;
  return jsonb_build_object('ok', true, 'outcome', 'LEVEL_SET',
    'message', v_card.label || case when p_level is null then ' ไม่ระบุสี' else ' เป็นบัตร' || app_private.card_colour(p_level) || ' ESI ' || p_level end,
    'card', app_private.card_row_json(v_card.id));
end;
$$;

-- ลงทะเบียนพร้อมสีใน transaction เดียว
create or replace function app.card_register_level(p_uid text, p_label text, p_prefix text, p_note text, p_level int)
returns jsonb language plpgsql as $$
declare
  v_res jsonb;
  v_set jsonb;
begin
  if p_level is not null and p_level not between 1 and 5 then
    return jsonb_build_object('ok', false, 'outcome', 'INVALID_LEVEL', 'message', 'สีบัตรต้องเป็นระดับ 1-5');
  end if;
  v_res := app.card_register(p_uid, p_label, p_prefix, p_note);
  if p_level is null or not (v_res->>'ok')::boolean then
    return v_res;
  end if;
  v_set := app.card_set_level((v_res->'card'->>'id')::uuid, p_level);
  return v_res || jsonb_build_object('card', v_set->'card');
end;
$$;

-- ตรวจหลังบันทึก ใน transaction เดียวกันและก่อน commit: เคสนี้ถือบัตรสีตรงกับ ESI ปัจจุบันหรือไม่
-- ใช้กับทุกทางที่ทำให้บัตรกับ ESI มาคู่กัน (แตะบัตร ประเมินจากรายการ เชื่อมบัตร เปลี่ยนบัตร)
-- p_ack คือสีที่จอเตือนแล้วและพยาบาลยืนยัน ต้องตรงกับสีบัตรจริง; ถ้าคืน ok=false ผู้เรียกต้อง rollback
create or replace function app.er_colour_guard(p_res jsonb, p_ack int, p_workstation_id text)
returns jsonb language plpgsql as $$
declare
  v_card app.nfc_card;
  v_acuity text;
begin
  if not (p_res->>'ok')::boolean or (p_res->>'replayed')::boolean then
    return p_res;
  end if;
  if p_res->>'encounter_id' is null then
    raise exception 'colour guard needs encounter_id';
  end if;
  v_card := app_private.er_current_card((p_res->>'encounter_id')::uuid);
  select current_acuity into v_acuity from app.encounter where id = (p_res->>'encounter_id')::uuid;
  if v_card.esi_level is null or v_acuity is null or v_acuity = 'ESI-' || v_card.esi_level then
    return p_res;
  end if;
  if p_ack is distinct from v_card.esi_level then
    return app_private.triage_fail('CONFIRM_REQUIRED',
      'บัตร' || app_private.card_colour(v_card.esi_level) || 'ไม่ตรงกับ ' || replace(v_acuity, '-', ' '),
      jsonb_build_object('confirm', jsonb_build_array('colour'), 'card_level', v_card.esi_level,
                         'case_esi', right(v_acuity, 1)::int));
  end if;
  perform app_private.log_encounter_event((p_res->>'encounter_id')::uuid, 'card_colour_mismatch', app_private.current_actor_id(),
    'nfc_card', v_card.id, 'ESI-' || v_card.esi_level, v_acuity, 'ws=' || btrim(p_workstation_id) || ' · ยืนยันใช้บัตรสีไม่ตรง');
  return p_res;
end;
$$;

commit;
