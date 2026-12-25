-- เคสซ้ำใน ER: หัวหน้าเวรบอกว่าเคสไม่มีบัตร (T-) เป็นคนเดียวกับอีกเคสหนึ่ง
-- เคสที่ซ้ำถูกปิดด้วย merged_into เหมือนการรวมเคสเดิม จึงหลุดจากทุกยอดเอง แต่ข้อมูลและประวัติอยู่ครบและเอากลับได้
-- เคสที่เก็บไว้ไม่ถูกแก้แม้แต่ช่องเดียว รันซ้ำได้
begin;

alter table app.encounter add column if not exists duplicate_marked_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'encounter_duplicate_shape') then
    alter table app.encounter add constraint encounter_duplicate_shape
      check (duplicate_marked_at is null or (merged_into is not null and status = 'closed'));
  end if;
end $$;
create index if not exists encounter_duplicate_idx on app.encounter (duplicate_marked_at) where duplicate_marked_at is not null;
create index if not exists encounter_merged_into_idx on app.encounter (merged_into) where merged_into is not null;

-- เหมือน 14 แต่เคสซ้ำไม่ส่งที่มาต่อ เพราะเอากลับแล้วค่าที่คัดลอกไปจะค้างอยู่ที่อีกเคส
drop trigger if exists encounter_carry_origin on app.encounter;
create trigger encounter_carry_origin after update of merged_into on app.encounter
  for each row when (new.merged_into is not null and old.merged_into is null and new.origin is not null
                     and new.duplicate_marked_at is null)
  execute function app_private.carry_origin_on_merge();

-- ชื่อที่พยาบาลเห็นบนจอ: บัตรใบล่าสุดของเคส แม้คืนไปแล้ว หรือรหัส T-
create or replace function app_private.er_case_label(p_encounter_id uuid)
returns text language sql stable as $$
  select coalesce(
    (select c.label from app.nfc_assignment a join app.nfc_card c on c.id = a.card_id
      where a.encounter_id = e.id order by lower(a.period) desc limit 1),
    e.temp_code, 'ไม่มีบัตร')
    from app.encounter e where e.id = p_encounter_id;
$$;

-- เหตุผลที่ตัดเคสนี้ออกไม่ได้; null = ตัดได้
create or replace function app_private.er_duplicate_source_problem(p_enc app.encounter)
returns jsonb language sql stable as $$
  select case
    when p_enc.id is null then app_private.triage_fail('NOT_FOUND', 'ไม่พบเคสนี้')
    when p_enc.status <> 'open' or p_enc.merged_into is not null then app_private.triage_fail('CLOSED_VISIT', 'เคสนี้ปิดไปแล้ว')
    when p_enc.current_location not in ('er', 'triage') then app_private.triage_fail('NOT_IN_ER', 'เคสนี้ไม่ได้อยู่ที่ ER')
    when (app_private.er_current_card(p_enc.id)).id is not null then
      app_private.triage_fail('HAS_CARD', 'เคสนี้มีบัตรแล้ว จึงตัดเป็นเคสซ้ำไม่ได้')
    when exists (select 1 from app.encounter k where k.merged_into = p_enc.id) then
      app_private.triage_fail('HAS_DUPLICATE', 'มีเคสอื่นรวมอยู่กับเคสนี้แล้ว ให้เก็บเคสนี้ไว้')
  end;
$$;

-- เหตุผลที่เก็บเคสนี้แทนไม่ได้; null = ใช้ได้ ใช้ทั้งตอนแสดงรายการและตอนบันทึก
create or replace function app_private.er_duplicate_target_problem(p_src app.encounter, p_tgt app.encounter)
returns jsonb language sql stable as $$
  select case
    when p_tgt.id is null then app_private.triage_fail('NOT_FOUND', 'ไม่พบเคสที่เลือกไว้')
    when p_tgt.id = p_src.id then app_private.triage_fail('BAD_REQUEST', 'เลือกเคสเดียวกันไม่ได้')
    when p_tgt.merged_into is not null then
      app_private.triage_fail('TARGET_GONE', 'เคสที่เลือกถูกรวมกับเคสอื่นไปแล้ว เลือกใหม่อีกครั้ง')
    when p_tgt.current_location not in ('er', 'triage') then app_private.triage_fail('NOT_IN_ER', 'เคสที่เลือกไม่ได้อยู่ที่ ER')
    when abs(extract(epoch from p_tgt.arrived_at - p_src.arrived_at)) > 12 * 3600 then
      app_private.triage_fail('TOO_FAR', 'สองเคสนี้มาถึงห่างกันเกิน 12 ชั่วโมง')
    -- เคสที่ตัดออกมี HN หรือ VN ที่อีกเคสไม่มีหรือไม่ตรง: อาจเป็นคนละคน หรือข้อมูลจะหายไปกับเคสที่ตัด
    when exists (
      select 1 from (select coalesce((select p.hn from app.patient p where p.id = p_src.patient_id), p_src.pending_hn) hn, p_src.his_visit_number vn) s,
                    (select coalesce((select p.hn from app.patient p where p.id = p_tgt.patient_id), p_tgt.pending_hn) hn, p_tgt.his_visit_number vn) t
       where (s.hn is not null and s.hn is distinct from t.hn) or (s.vn is not null and s.vn is distinct from t.vn)) then
      app_private.triage_fail('IDENTITY_MISMATCH', 'HN หรือ VN ของสองเคสนี้ไม่ตรงกัน จึงยังไม่ตัดออก')
  end;
$$;

-- เคสที่อาจเป็นคนเดียวกัน เรียงจากเวลามาถึงใกล้ที่สุด ไม่ส่ง HN/VN
create or replace function app.er_duplicate_candidates(p_encounter_id uuid)
returns jsonb language plpgsql stable as $$
declare
  v_src app.encounter;
  v_bad jsonb;
begin
  select * into v_src from app.encounter where id = p_encounter_id;
  v_bad := app_private.er_duplicate_source_problem(v_src);
  if v_bad is not null then
    return v_bad;
  end if;
  return jsonb_build_object('ok', true, 'candidates', coalesce((
    select jsonb_agg(to_jsonb(x) - 'gap' order by x.gap, x.encounter_id) from (
      select e.id encounter_id, app_private.er_case_label(e.id) label, e.temp_code, e.bed_label, e.status, e.disposition,
             e.arrived_at, e.departed_at, e.origin, t.esi, t.triaged_at,
             abs(extract(epoch from e.arrived_at - v_src.arrived_at)) gap
        from app.encounter e
        left join lateral (select * from app.triage_record r where r.encounter_id = e.id order by r.seq desc limit 1) t on true
       where e.arrived_at between v_src.arrived_at - interval '12 hours' and v_src.arrived_at + interval '12 hours'
         and app_private.er_duplicate_target_problem(v_src, e) is null
       order by gap, e.id limit 30) x), '[]'::jsonb));
end;
$$;

create or replace function app.er_mark_duplicate(
  p_workstation_id text, p_encounter_id uuid, p_duplicate_of uuid, p_expected_revision bigint, p_confirmed boolean, p_idempotency_key text
)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('duplicate', p_encounter_id, p_duplicate_of, p_expected_revision)::text);
  v_actor uuid := app_private.current_actor_id();
  v_src app.encounter;
  v_tgt app.encounter;
  v_res jsonb;
begin
  v_res := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_res is not null then
    -- คำขอเดิมเคยสำเร็จ แต่มีคนเอาเคสกลับไปแล้ว: ห้ามตอบว่าสำเร็จ
    if (v_res->>'ok')::boolean and not exists (
      select 1 from app.encounter where id = p_encounter_id and merged_into = p_duplicate_of and duplicate_marked_at is not null) then
      return app_private.triage_fail('DUPLICATE_REQUEST', 'เคสนี้ถูกเอากลับไปแล้ว เปิดเคสใหม่แล้วลองอีกครั้ง');
    end if;
    return v_res;
  end if;

  -- ล็อกสองเคสตามลำดับเดียวกันเสมอ กันสองจอเลือกให้ซ้ำกันไปมา (A ซ้ำ B และ B ซ้ำ A)
  perform 1 from app.encounter e where e.id in (p_encounter_id, p_duplicate_of) order by e.id for update;
  select * into v_src from app.encounter where id = p_encounter_id;
  select * into v_tgt from app.encounter where id = p_duplicate_of;
  v_res := coalesce(app_private.er_duplicate_source_problem(v_src), app_private.er_duplicate_target_problem(v_src, v_tgt));
  if v_res is not null then
    return v_res;
  end if;
  if (select max(t.seq) from app.triage_record t where t.encounter_id = v_src.id) is distinct from p_expected_revision then
    return app_private.triage_fail('STALE', 'เคสนี้เพิ่งถูกประเมินใหม่จากอีกหน้าจอ จึงยังไม่ตัดออก ตรวจอีกครั้งก่อน');
  end if;
  if p_confirmed is not true then
    return app_private.triage_fail('CONFIRM_REQUIRED', 'ยืนยันก่อนว่าเป็นผู้ป่วยรายเดียวกัน');
  end if;

  update app.encounter set status = 'closed', merged_into = v_tgt.id, duplicate_marked_at = clock_timestamp() where id = v_src.id;
  perform app_private.log_encounter_event(v_src.id, 'er_duplicate_marked', v_actor, 'encounter', v_tgt.id,
    v_src.temp_code, app_private.er_case_label(v_tgt.id), 'ws=' || btrim(p_workstation_id) || ' · ตัดออกจากยอดเพราะเป็นเคสซ้ำ');
  v_res := jsonb_build_object('ok', true, 'outcome', 'DUPLICATE_MARKED', 'encounter_id', v_src.id, 'label', app_private.er_case_label(v_src.id),
    'duplicate_of', v_tgt.id, 'duplicate_of_label', app_private.er_case_label(v_tgt.id), 'request_hash', v_hash);
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || p_idempotency_key, v_actor, v_res);
  return v_res;
end;
$$;

create or replace function app.er_undo_duplicate(p_workstation_id text, p_encounter_id uuid, p_idempotency_key text)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('undo_duplicate', p_encounter_id)::text);
  v_actor uuid := app_private.current_actor_id();
  v_enc app.encounter;
  v_res jsonb;
begin
  v_res := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_res is not null then
    if (v_res->>'ok')::boolean and exists (select 1 from app.encounter where id = p_encounter_id and duplicate_marked_at is not null) then
      return app_private.triage_fail('DUPLICATE_REQUEST', 'เคสนี้ถูกตัดเป็นเคสซ้ำอีกครั้งแล้ว โหลดหน้าใหม่แล้วลองอีกครั้ง');
    end if;
    return v_res;
  end if;
  select * into v_enc from app.encounter where id = p_encounter_id for update;
  -- เคสที่รวมตอนเชื่อมบัตรไม่ใช่เคสซ้ำ เอากลับทางนี้ไม่ได้
  if v_enc.id is null or v_enc.duplicate_marked_at is null then
    return app_private.triage_fail('NOT_DUPLICATE', 'เคสนี้ไม่ได้ถูกตัดเป็นเคสซ้ำ หรือถูกเอากลับไปแล้ว');
  end if;
  if v_enc.duplicate_marked_at < clock_timestamp() - interval '24 hours' then
    return app_private.triage_fail('UNDO_EXPIRED', 'เกิน 24 ชั่วโมงแล้ว จึงเอากลับไม่ได้');
  end if;
  update app.encounter set status = 'open', merged_into = null, duplicate_marked_at = null where id = v_enc.id;
  perform app_private.log_encounter_event(v_enc.id, 'er_duplicate_undone', v_actor, 'encounter', v_enc.merged_into,
    app_private.er_case_label(v_enc.merged_into), v_enc.temp_code, 'ws=' || btrim(p_workstation_id) || ' · เอากลับเข้ายอด');
  v_res := jsonb_build_object('ok', true, 'outcome', 'DUPLICATE_UNDONE', 'encounter_id', v_enc.id,
    'label', app_private.er_case_label(v_enc.id), 'request_hash', v_hash);
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || p_idempotency_key, v_actor, v_res);
  return v_res;
end;
$$;

-- เคสที่ตัดออกใน 24 ชั่วโมงและยังเอากลับได้ ต่อท้ายรายการเคสเปิด; now ให้จอเทียบเวลาโดยไม่พึ่งนาฬิกาเครื่อง
create or replace function app.er_recent_duplicates()
returns jsonb language sql stable as $$
  select jsonb_build_object('now', clock_timestamp(), 'duplicates', coalesce(jsonb_agg(jsonb_build_object(
      'encounter_id', e.id, 'label', app_private.er_case_label(e.id), 'duplicate_of_label', app_private.er_case_label(e.merged_into),
      'esi', substring(e.current_acuity from '^ESI-([1-5])$')::int, 'arrived_at', e.arrived_at, 'bed_label', e.bed_label,
      'marked_at', e.duplicate_marked_at,
      'marked_by', (select app_private.staff_name(v.actor_id) from app.encounter_event v
                     where v.encounter_id = e.id and v.event_type = 'er_duplicate_marked' order by v.created_at desc limit 1)
    ) order by e.duplicate_marked_at desc), '[]'::jsonb))
    from app.encounter e
   where e.duplicate_marked_at > clock_timestamp() - interval '24 hours';
$$;

commit;
