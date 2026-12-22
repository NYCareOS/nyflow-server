-- NYFlow Link - ความปลอดภัยผู้ป่วย ชุดที่ 1
-- ยกเลิกจำหน่ายซ้ำ, ห้ามรวมเคสต่าง HN, บันทึก HN ต้องยืนยันตัวตน, จอเก่าทับ ESI ใหม่ไม่ได้, ไม่ลบเคสที่ยังเปิด
-- แทนที่ฟังก์ชันเดิมด้วยลายเซ็นเดิม ไม่แก้ข้อมูลที่มีอยู่ รันซ้ำได้ ไม่อ่านหรือเขียน HIWIN

begin;

-- เหมือน 11 เพิ่ม revision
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

-- ด่านก่อนบันทึก ESI: ถ้ามีการคัดกรองแทรกหลังจากที่จอนี้โหลดเคส ให้ยกเลิกทั้งรายการ (เทียบค่า ESI อย่างเดียวจับ 3 -> 2 -> 3 ไม่ได้)
-- p_check = false คือจอรุ่นเก่าที่ยังไม่ส่งเลขลำดับมา ใช้กติกาเดิม แล้วต่อด้วยการเตือนสีบัตรเหมือนเดิม
create or replace function app.er_save_guard(p_res jsonb, p_ack int, p_workstation_id text, p_expected_revision bigint, p_check boolean)
returns jsonb language plpgsql as $$
declare
  v_before bigint;
begin
  if p_check and (p_res->>'ok')::boolean and not coalesce((p_res->>'replayed')::boolean, false) then
    select max(t.seq) into v_before from app.triage_record t
     where t.encounter_id = (p_res->>'encounter_id')::uuid
       and t.seq < (select n.seq from app.triage_record n where n.id = (p_res->>'triage_id')::uuid);
    if v_before is distinct from p_expected_revision then
      return app_private.triage_fail('STALE', 'มีการประเมินใหม่จากอีกหน้าจอ ยังไม่ได้บันทึก ตรวจค่าล่าสุดก่อน');
    end if;
  end if;
  return app.er_colour_guard(p_res, p_ack, p_workstation_id);
end;
$$;

-- เหมือน 01 เพิ่ม: ยืนยันตัวตนก่อนบันทึก HN, รหัสคำขอเดิมใช้ได้กับ HN และ VN เดิมเท่านั้น, เก็บ HN เดิมเมื่อแก้
create or replace function app.registration_bind(
  p_session_id uuid,
  p_workstation_id text,
  p_raw_hn text,
  p_his_vn text,
  p_identity_verified boolean,
  p_idempotency_key text,
  p_allow_pending_vn boolean default false
)
returns jsonb
language plpgsql
as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_hn text := app_private.registration_normalize_hn(p_raw_hn);
  v_vn text := nullif(btrim(coalesce(p_his_vn, '')), '');
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_cached jsonb;
  v_hash text;
  v_old_hn text;
  v_sess app.registration_binding_session;
  v_enc app.encounter;
  v_his_v app.his_visit;
  v_his_p app.his_patient;
  v_patient_id uuid;
  v_now timestamptz := clock_timestamp();
  v_actor uuid := app_private.current_actor_id();
  v_res jsonb;
begin
  if v_key = '' then
    raise exception 'idempotency_key is required' using errcode = '22023';
  end if;

  -- กดซ้ำพร้อมกันด้วยรหัสเดิม: รอคำขอแรกจบก่อน แล้วตอบผลเดียวกัน
  perform pg_advisory_xact_lock(hashtextextended('bind:' || v_key, 0));
  v_hash := md5(jsonb_build_array('bind', (select encounter_id from app.registration_binding_session where id = p_session_id), v_hn, v_vn)::text);
  select response into v_cached
    from app.registration_idempotency
   where idempotency_key = v_key;
  if v_cached is not null then
    -- คำตอบที่บันทึกก่อนอัปเดตยังไม่มี request_hash จึงเทียบเลขที่บันทึกไว้แทน
    if (case when v_cached ? 'request_hash' then v_cached->>'request_hash' = v_hash
            else coalesce(v_cached->>'his_hn', v_hn) = v_hn and v_cached->>'his_vn' is not distinct from v_vn end) then
      return v_cached;
    end if;
    return jsonb_build_object('ok', false, 'outcome', 'DUPLICATE_REQUEST', 'message', 'คำขอนี้ถูกใช้กับ HN หรือ VN อื่นไปแล้ว ยังไม่ได้บันทึก กรุณาแตะบัตรใหม่');
  end if;

  if v_hn = '' or length(v_hn) > 12 then
    return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'รูปแบบ HN ไม่ถูกต้อง');
  end if;

  select * into v_sess
    from app.registration_binding_session
   where id = p_session_id
   for update;

  if v_sess.id is null or not v_sess.active or v_sess.workstation_id <> v_ws then
    return jsonb_build_object('ok', false, 'outcome', 'SESSION_EXPIRED', 'message', 'Session ไม่ตรงกับเครื่องหรือถูกแทนที่แล้ว');
  end if;
  if v_now > v_sess.expires_at then
    update app.registration_binding_session set active = false, state = 'EXPIRED' where id = v_sess.id;
    return jsonb_build_object('ok', false, 'outcome', 'SESSION_EXPIRED', 'message', 'Session หมดอายุ กรุณาแตะบัตรใหม่');
  end if;

  select * into v_enc from app.encounter where id = v_sess.encounter_id for update;
  if v_enc.id is null or v_enc.status <> 'open' then
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'Encounter ปิดไปแล้ว');
  end if;

  if v_enc.registration_status = 'bound' then
    if v_vn is not null and v_enc.his_visit_number = v_vn then
      v_res := jsonb_build_object(
        'ok', true, 'outcome', 'ALREADY_BOUND',
        'encounter_id', v_enc.id, 'his_vn', v_enc.his_visit_number, 'arrived_at', v_enc.arrived_at,
        'request_hash', v_hash
      );
      insert into app.registration_idempotency (idempotency_key, actor_id, response)
      values (v_key, v_actor, v_res) on conflict do nothing;
      return v_res;
    end if;
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'บัตรนี้ผูกกับ VN อื่นแล้ว');
  end if;

  if v_vn is null and not coalesce(p_allow_pending_vn, false) then
    return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'ยังไม่ได้เลือก VN');
  end if;
  -- ต้องยืนยันตัวตนทั้งสองทาง: ผูก VN และบันทึก HN ไว้ก่อน
  if not coalesce(p_identity_verified, false) then
    return jsonb_build_object('ok', false, 'outcome', 'IDENTITY_NOT_VERIFIED', 'message', 'ต้องยืนยันตัวตนผู้ป่วยอย่างน้อย 2 ตัวระบุก่อนผูก');
  end if;
  v_old_hn := case when v_enc.pending_hn <> v_hn then v_enc.pending_hn end;

  if v_vn is null then
    update app.encounter
       set registration_status = 'pending_vn',
           pending_hn = v_hn,
           verified_by = v_actor,
           verified_at = v_now
     where id = v_enc.id;

    update app.registration_binding_session
       set active = false, state = 'PENDING_VN'
     where id = v_sess.id;

    perform app_private.log_encounter_event(
      v_enc.id, 'registration_pending_vn', v_actor, 'registration_binding_session', v_sess.id,
      v_enc.registration_status::text, 'pending_vn', 'ws=' || v_ws
    );

    if v_old_hn is not null then
      perform app_private.log_encounter_event(v_enc.id, 'registration_hn_changed', v_actor, 'encounter', v_enc.id, v_old_hn, v_hn, 'ws=' || v_ws);
    end if;
    v_res := jsonb_build_object(
      'ok', true, 'outcome', 'PENDING_VN',
      'encounter_id', v_enc.id, 'his_hn', v_hn, 'arrived_at', v_enc.arrived_at,
      'request_hash', v_hash
    );
    insert into app.registration_idempotency (idempotency_key, actor_id, response)
    values (v_key, v_actor, v_res) on conflict do nothing;
    return v_res;
  end if;

  select * into v_his_v from app.his_visit where vn = v_vn and hn = v_hn;
  if v_his_v.vn is null then
    return jsonb_build_object('ok', false, 'outcome', 'VISIT_NOT_FOUND', 'message', 'ไม่พบ VN นี้สำหรับ HN ที่สแกน');
  end if;

  select * into v_his_p from app.his_patient where hn = v_hn;
  insert into app.patient (hn, display_name, birthdate, sex)
  values (
    v_hn,
    coalesce(nullif(btrim(concat_ws(' ', v_his_p.title, v_his_p.first_name, v_his_p.last_name)), ''), 'HN ' || v_hn),
    v_his_p.birthdate,
    coalesce(v_his_p.sex, 'unknown')
  )
  on conflict (hn) do update set updated_at = now()
  returning id into v_patient_id;

  begin
    update app.encounter
       set patient_id = v_patient_id,
           his_visit_number = v_vn,
           pending_hn = null,
           registration_status = 'bound',
           registration_at = coalesce(v_his_v.registered_at, v_now),
           verified_by = v_actor,
           verified_at = v_now
     where id = v_enc.id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'outcome', 'CONFLICT', 'message', 'VN นี้ถูกผูกกับรายการอื่นอยู่แล้ว');
  end;

  update app.registration_binding_session
     set active = false, state = 'BOUND'
   where id = v_sess.id;

  perform app_private.log_encounter_event(
    v_enc.id, 'registration_bound', v_actor, 'registration_binding_session', v_sess.id,
    v_enc.registration_status::text, 'bound', 'ws=' || v_ws
  );

  if v_old_hn is not null then
    perform app_private.log_encounter_event(v_enc.id, 'registration_hn_changed', v_actor, 'encounter', v_enc.id, v_old_hn, v_hn, 'ws=' || v_ws);
  end if;
  v_res := jsonb_build_object(
    'ok', true,
    'outcome', 'BOUND',
    'encounter_id', v_enc.id,
    'patient_id', v_patient_id,
    'his_hn', v_hn,
    'his_vn', v_vn,
    'arrived_at', v_enc.arrived_at,
    'request_hash', v_hash
  );
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values (v_key, v_actor, v_res) on conflict do nothing;
  return v_res;
end;
$$;

-- เหมือน 03 เพิ่ม: เทียบ HN และ VN ก่อนรวมเคส
create or replace function app.triage_link_card(
  p_workstation_id text, p_encounter_id uuid, p_card_uid text,
  p_expected_card_encounter_id uuid, p_confirmed boolean, p_idempotency_key text
)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('link', p_encounter_id, app_private.nfc_normalize_uid(p_card_uid))::text);
  v_cached jsonb;
  v_card_id uuid;
  v_ctx jsonb;
  v_target jsonb;
  v_target_id uuid;
  v_enc app.encounter;
  v_src app.triage_record;
  v_rec app.triage_record;
  v_src_id record;
  v_tgt_id record;
  v_actor uuid := app_private.current_actor_id();
begin
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;

  select id into v_card_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid) for update;
  perform 1 from app.encounter e
    where e.id = p_encounter_id
       or e.id in (select encounter_id from app.nfc_assignment where card_id = v_card_id and upper_inf(period))
    order by e.id for update;

  select * into v_enc from app.encounter where id = p_encounter_id;
  if v_enc.id is null or v_enc.status <> 'open' or v_enc.temp_code is null
     or exists (select 1 from app.nfc_assignment where encounter_id = v_enc.id and upper_inf(period)) then
    return app_private.triage_fail('ALREADY_LINKED', 'เคสนี้เชื่อมบัตรหรือปิดไปแล้ว');
  end if;

  v_ctx := app.triage_card_context(p_card_uid);
  if not (v_ctx->>'ok')::boolean then
    return v_ctx;
  end if;
  v_target := nullif(v_ctx->'encounter', 'null'::jsonb);
  v_target_id := (v_target->>'id')::uuid;
  if v_target_id is distinct from p_expected_card_encounter_id then
    return app_private.triage_fail('STALE', 'ข้อมูลบัตรเปลี่ยนไปแล้ว กรุณาแตะบัตรใหม่');
  end if;

  select * into v_src from app.triage_record where encounter_id = v_enc.id order by seq desc limit 1;

  if v_target_id is null then
    insert into app.nfc_assignment (card_id, encounter_id, assigned_by) values (v_card_id, v_enc.id, v_actor);
    perform app_private.log_encounter_event(v_enc.id, 'card_linked_late', v_actor, 'nfc_card', v_card_id,
      v_enc.temp_code, v_ctx->>'card_label', 'ws=' || btrim(p_workstation_id) || ' · backfilled');
    return app_private.triage_success(v_src, p_idempotency_key, v_hash, 'CARD_LINKED', v_ctx->>'card_label');
  end if;

  if v_target->>'current_acuity' is not null then
    return app_private.triage_fail('CARD_IN_USE', 'บัตรนี้มีผู้ป่วยที่คัดกรองแล้ว ใช้บัตรใบอื่น');
  end if;
  if (v_target->>'is_old')::boolean or (v_target->>'is_other_location')::boolean then
    return app_private.triage_fail('CARD_IN_USE', 'บัตรนี้ผูกกับรายการเก่าหรือรายการนอก ER ใช้บัตรใบอื่น');
  end if;
  -- คนละ HN หรือ VN ห้ามรวม แม้กดยืนยัน; ข้อความไม่บอกเลขเพราะจอนี้คนอื่นมองเห็น
  select coalesce(p.hn, e.pending_hn) as hn, e.his_visit_number as vn into v_src_id
    from app.encounter e left join app.patient p on p.id = e.patient_id where e.id = v_enc.id;
  select coalesce(p.hn, e.pending_hn) as hn, e.his_visit_number as vn into v_tgt_id
    from app.encounter e left join app.patient p on p.id = e.patient_id where e.id = v_target_id;
  if v_src_id.hn <> v_tgt_id.hn or v_src_id.vn <> v_tgt_id.vn then
    return app_private.triage_fail('IDENTITY_MISMATCH', 'HN ของเคสนี้กับบัตรใบนี้ไม่ตรงกัน จึงไม่รวม ใช้บัตรใบที่ว่าง หรือให้ห้องบัตรหรือหัวหน้าเวรตรวจ HN ก่อน');
  end if;
  if (v_src_id.hn is not null and v_tgt_id.hn is null) or (v_src_id.vn is not null and v_tgt_id.vn is null) then
    return app_private.triage_fail('CARD_IN_USE', 'เคสนี้มี HN แล้ว แต่รายการของบัตรใบนี้ยังไม่มีข้อมูลครบ ถ้ารวมข้อมูลจะหาย ใช้บัตรใบที่ว่างแทน');
  end if;
  if not coalesce(p_confirmed, false) then
    return app_private.triage_fail('CONFIRM_REQUIRED', 'บัตรนี้จุดแรกรับเปิดรายการไว้แล้ว ยืนยันว่าเป็นผู้ป่วยรายเดียวกัน',
                                   jsonb_build_object('confirm', jsonb_build_array('merge'), 'card', v_ctx));
  end if;

  -- คัดลอกประวัติทุกแถวตามลำดับ คงเวลาคัดกรองเดิม; รายการชั่วคราวเดิมยังอยู่ครบแต่ปิดไว้
  for v_src in select * from app.triage_record where encounter_id = v_enc.id order by seq loop
    v_rec := app_private.triage_append(v_target_id, v_src.esi, v_src.triaged_at, 'backfilled', 'merged',
                                       v_card_id, p_workstation_id, v_src.reason, v_src.id);
  end loop;
  update app.encounter set status = 'closed', merged_into = v_target_id where id = v_enc.id;
  perform app_private.log_encounter_event(v_enc.id, 'temporary_visit_merged', v_actor, 'encounter', v_target_id,
    v_enc.temp_code, v_ctx->>'card_label', 'ws=' || btrim(p_workstation_id));
  return app_private.triage_success(v_rec, p_idempotency_key, v_hash, 'CARD_MERGED', v_ctx->>'card_label');
end;
$$;

-- เหมือน 07 เพิ่ม: ไม่ตอบสำเร็จถ้าเคสถูกปิดอีกครั้ง และต้องเป็นบัตรใบเดิม
create or replace function app.triage_undo_depart(
  p_workstation_id text,
  p_encounter_id uuid,
  p_card_uid text,
  p_idempotency_key text default null
)
returns jsonb language plpgsql as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_key text := coalesce(nullif(btrim(coalesce(p_idempotency_key, '')), ''), gen_random_uuid()::text);
  v_hash text := md5(jsonb_build_array('undo_depart', p_encounter_id, app_private.nfc_normalize_uid(p_card_uid))::text);
  v_cached jsonb;
  v_card app.nfc_card%rowtype;
  v_enc app.encounter%rowtype;
  v_in_use boolean;
  v_now timestamptz := clock_timestamp();
  v_prev_disp text;
  v_actor uuid := app_private.current_actor_id();
  v_resp jsonb;
begin
  if v_ws = '' or p_encounter_id is null then
    return app_private.triage_fail('BAD_REQUEST', 'ข้อมูลไม่ครบสำหรับการยกเลิกการจำหน่าย');
  end if;

  v_cached := app_private.triage_idempotent_reply(v_key, v_hash);
  if v_cached is not null then
    -- คำขอเดิมที่เคยเปิดเคสไปแล้ว แต่เคสถูกจำหน่ายอีกครั้ง: ห้ามตอบว่าสำเร็จ
    if (v_cached->>'ok')::boolean and exists (select 1 from app.encounter where id = p_encounter_id and status = 'closed') then
      return app_private.triage_fail('DUPLICATE_REQUEST', 'ยังไม่ได้เปิดเคส เพราะคำขอนี้เคยใช้ไปแล้วและเคสถูกจำหน่ายอีกครั้ง โหลดหน้าใหม่แล้วลองอีกครั้ง');
    end if;
    return v_cached;
  end if;

  select * into v_card
    from app.nfc_card
   where uid = app_private.nfc_normalize_uid(p_card_uid)
     for update;
  if v_card.id is null or not v_card.active then
    return app_private.triage_fail('INACTIVE_CARD', 'บัตรใบนี้ถูกปิดใช้งานหรือไม่อยู่ในทะเบียน');
  end if;

  select * into v_enc
    from app.encounter
   where id = p_encounter_id
     for update;
  if v_enc.id is null then
    return app_private.triage_fail('NOT_FOUND', 'ไม่พบรายการผู้ป่วยนี้');
  end if;

  if v_enc.status <> 'closed' or v_enc.departed_at is null then
    return app_private.triage_fail('NOT_CLOSED', 'รายการนี้ยังไม่ได้จำหน่ายออกหรือถูกเปิดกลับไปแล้ว');
  end if;

  if v_enc.departed_at < v_now - interval '15 minutes' then
    return app_private.triage_fail('UNDO_EXPIRED', 'เกินช่วงเวลา 15 นาทีที่อนุญาตให้ยกเลิกการจำหน่าย');
  end if;

  select exists(
    select 1 from app.nfc_assignment a
     where a.card_id = v_card.id
       and upper_inf(a.period)
  ) into v_in_use;

  if v_in_use then
    return app_private.triage_fail('CARD_IN_USE', 'บัตรใบนี้ถูกนำไปใช้กับผู้ป่วยรายใหม่แล้ว ไม่สามารถยกเลิกการจำหน่ายได้');
  end if;

  -- บัตรต้องเป็นใบที่คืนพร้อมการจำหน่ายครั้งนี้ ไม่ใช่บัตรว่างใบใดก็ได้
  if not exists (select 1 from app.nfc_assignment a
                  where a.encounter_id = v_enc.id and a.card_id = v_card.id and upper(a.period) = v_enc.departed_at) then
    return app_private.triage_fail('WRONG_CARD', 'ไม่ใช่บัตรใบเดิมของเคสนี้ ใช้ใบที่คืนตอนจำหน่าย');
  end if;

  v_prev_disp := v_enc.disposition;

  update app.encounter
     set status = 'open',
         departed_at = null,
         disposition = null,
         delay_reason = null,
         delay_note = null
   where id = v_enc.id;

  insert into app.nfc_assignment (encounter_id, card_id, period, assigned_by)
  values (v_enc.id, v_card.id, tstzrange(v_now, null, '[)'), v_actor);

  perform app_private.log_encounter_event(
    v_enc.id,
    'er_depart_undone',
    v_actor,
    'encounter',
    v_enc.id,
    v_prev_disp,
    'open',
    'ws=' || v_ws || ' · card=' || v_card.label || ' · ยกเลิกการจำหน่ายออกจาก ER'
  );

  v_resp := jsonb_build_object(
    'ok', true,
    'outcome', 'DEPART_UNDONE',
    'encounter_id', v_enc.id,
    'card_label', v_card.label,
    'previous_disposition', v_prev_disp,
    'request_hash', v_hash
  );

  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || v_key, v_actor, v_resp)
  on conflict (idempotency_key) do nothing;

  return v_resp;
end;
$$;

-- เหมือน 10 เพิ่ม: ไม่ตอบสำเร็จถ้าเคสถูกปิดอีกครั้ง และไม่ทิ้งบัตรที่เพิ่งคืน
create or replace function app.er_undo_depart_case(p_workstation_id text, p_encounter_id uuid, p_idempotency_key text)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('undo_depart_case', p_encounter_id)::text);
  v_cached jsonb;
  v_enc app.encounter;
  v_actor uuid := app_private.current_actor_id();
  v_res jsonb;
begin
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    -- คำขอเดิมที่เคยเปิดเคสไปแล้ว แต่เคสถูกจำหน่ายอีกครั้ง: ห้ามตอบว่าสำเร็จ
    if (v_cached->>'ok')::boolean and exists (select 1 from app.encounter where id = p_encounter_id and status = 'closed') then
      return app_private.triage_fail('DUPLICATE_REQUEST', 'ยังไม่ได้เปิดเคส เพราะคำขอนี้เคยใช้ไปแล้วและเคสถูกจำหน่ายอีกครั้ง โหลดหน้าใหม่แล้วลองอีกครั้ง');
    end if;
    return v_cached;
  end if;
  select * into v_enc from app.encounter where id = p_encounter_id for update;
  if v_enc.id is null then
    return app_private.triage_fail('NOT_FOUND', 'ไม่พบเคสนี้');
  end if;
  if v_enc.status <> 'closed' or v_enc.departed_at is null then
    return app_private.triage_fail('NOT_CLOSED', 'รายการนี้ยังไม่ได้จำหน่ายออกหรือถูกเปิดกลับไปแล้ว');
  end if;
  if v_enc.departed_at < clock_timestamp() - interval '15 minutes' then
    return app_private.triage_fail('UNDO_EXPIRED', 'เกินช่วงเวลา 15 นาทีที่อนุญาตให้ยกเลิกการจำหน่าย');
  end if;
  -- บัตรที่คืนตอนจำหน่ายยังว่างอยู่: ต้องเปิดเคสพร้อมบัตรใบนั้น ไม่ปล่อยให้เคสกลายเป็นไม่มีบัตร
  if exists (select 1 from app.nfc_assignment a join app.nfc_card c on c.id = a.card_id
              where a.encounter_id = v_enc.id and upper(a.period) = v_enc.departed_at and c.active
                and not exists (select 1 from app.nfc_assignment b where b.card_id = a.card_id and upper_inf(b.period))) then
    return app_private.triage_fail('CARD_REQUIRED', 'เคสนี้มีบัตรที่เพิ่งคืนและยังว่างอยู่ ให้ยกเลิกการจำหน่ายพร้อมบัตรใบเดิม');
  end if;
  update app.encounter
     set status = 'open', departed_at = null, disposition = null, delay_reason = null, delay_note = null,
         temp_code = coalesce(temp_code, 'T-' || to_char(nextval('app.triage_temp_code_seq'), 'FM99990000'))
   where id = p_encounter_id returning * into v_enc;
  perform app_private.log_encounter_event(p_encounter_id, 'er_depart_undone', v_actor, 'encounter', p_encounter_id,
    null, 'open', 'ws=' || btrim(p_workstation_id) || ' · no_card · ยกเลิกการจำหน่ายออกจาก ER');
  v_res := jsonb_build_object('ok', true, 'outcome', 'DEPART_UNDONE', 'encounter_id', p_encounter_id,
                              'card_label', v_enc.temp_code, 'request_hash', v_hash);
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || p_idempotency_key, v_actor, v_res);
  return v_res;
end;
$$;

-- เหมือน 08 แต่ลบเฉพาะเคสที่ปิดแล้ว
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

  -- 1) เคสที่จะลบ: ปิดแล้ว และทั้งวันมาถึงกับวันจำหน่ายอยู่ก่อนจุดตัด (เคสที่ยังเปิดไม่ลบ ไม่ว่าจะเก่าแค่ไหน) ยกเว้นเคสที่เคสใหม่กว่ายังอ้างถึง (รวมเคส/คัดลอกผลคัดกรอง)
  create temp table if not exists purge_encounter (id uuid primary key) on commit drop;
  truncate purge_encounter;
  insert into purge_encounter select e.id from app.encounter e
   where e.status = 'closed' and e.arrived_at < v_cutoff and coalesce(e.departed_at, e.arrived_at) < v_cutoff;
  loop -- เคสที่เพิ่งถูกยกเว้นอาจอ้างถึงเคสอื่นต่ออีกทอด
    delete from purge_encounter p
     where exists (select 1 from app.encounter k
                    where k.merged_into = p.id
                      and k.id not in (select id from purge_encounter))
        or exists (select 1 from app.triage_record t
                     join app.triage_record s on s.id = t.source_record_id
                    where s.encounter_id = p.id
                      and t.encounter_id not in (select id from purge_encounter));
    exit when not found;
  end loop;

  -- 2) เก็บสรุปรายวันก่อนลบ (วันที่บันทึกแล้วไม่เขียนทับ)
  for v_day in
    select distinct (e.arrived_at at time zone 'Asia/Bangkok')::date
      from app.encounter e join purge_encounter p on p.id = e.id
  loop
    insert into app.er_daily_summary (day, summary)
    values (v_day, jsonb_build_object(
      'all', app.er_shift_summary(v_day, 'all'),
      'morning', app.er_shift_summary(v_day, 'morning'),
      'afternoon', app.er_shift_summary(v_day, 'afternoon'),
      'night', app.er_shift_summary(v_day, 'night')))
    on conflict (day) do nothing;
  end loop;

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
