-- NYFlow Link - จัดการเคส ER โดยไม่ต้องแตะบัตรเดิม (บัตรหาย/ชำรุด/ยังไม่มีบัตร)
-- เลือกเคสจากรายการที่เปิดอยู่ แล้วประเมินซ้ำ เปลี่ยนบัตร หรือจำหน่ายได้ เคสเดิม เวลามาถึง และประวัติ ESI ไม่เปลี่ยน
-- รันซ้ำได้ ไม่อ่านหรือเขียน HIWIN

begin;

-- บัตรที่ผูกอยู่ตอนนี้ (null = ไม่มีบัตร)
create or replace function app_private.er_current_card(p_encounter_id uuid)
returns app.nfc_card language sql stable as $$
  select c.* from app.nfc_assignment a join app.nfc_card c on c.id = a.card_id
   where a.encounter_id = p_encounter_id and upper_inf(a.period)
   order by lower(a.period) desc limit 1;
$$;

-- รายการเคสที่เปิดอยู่ใน ER ทั้งหมด (ไม่คืนชื่อ HN หรือ VN)
create or replace function app.er_open_cases()
returns jsonb language sql stable as $$
  select jsonb_build_object('ok', true, 'cases', coalesce(jsonb_agg(jsonb_build_object(
      'encounter_id', e.id, 'arrived_at', e.arrived_at, 'esi', t.esi, 'triaged_at', t.triaged_at,
      'previous_acuity', t.previous_acuity, 'time_quality', t.time_quality, 'reason', t.reason,
      'times', (select count(*) from app.triage_record x where x.encounter_id = e.id),
      'card_label', c.label, 'card_active', c.active, 'temp_code', e.temp_code, 'bed_label', e.bed_label,
      'registration_status', e.registration_status, 'status', e.status,
      'is_old', e.arrived_at < clock_timestamp() - interval '12 hours'
    ) order by (c.label is null) desc, e.arrived_at desc), '[]'::jsonb))
    from app.encounter e
    left join lateral (select * from app.triage_record x where x.encounter_id = e.id order by x.seq desc limit 1) t on true
    left join lateral app_private.er_current_card(e.id) c on true
   where e.status = 'open' and e.merged_into is null and e.current_location in ('er', 'triage');
$$;

-- เปิดดูทีละเคส: มี HN/VN เฉพาะที่ผูกแล้ว ให้พยาบาลเทียบกับใบคิวก่อนทำรายการ (ไม่มีชื่อ)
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
    'hn', coalesce((select p.hn from app.patient p where p.id = v_enc.patient_id), v_enc.pending_hn),
    'vn', v_enc.his_visit_number,
    'encounter', app_private.triage_encounter_json(v_enc.id));
end;
$$;

-- ประเมิน ESI โดยเลือกเคส: เพิ่มประวัติในเคสเดิม ไม่เปิดผู้ป่วยรายใหม่
create or replace function app.triage_record_by_case(
  p_workstation_id text, p_encounter_id uuid, p_esi int, p_expected_acuity text, p_confirmed boolean,
  p_reason text, p_triaged_at timestamptz, p_idempotency_key text
)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('case', p_encounter_id, p_esi, nullif(btrim(p_reason), ''), p_triaged_at)::text);
  v_cached jsonb;
  v_ctx jsonb;
  v_last timestamptz;
  v_err text;
  v_rec app.triage_record;
begin
  if p_esi is null or p_esi not between 1 and 5 then
    raise exception 'esi must be between 1 and 5' using errcode = '22023';
  end if;
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;
  perform 1 from app.encounter where id = p_encounter_id for update;
  v_ctx := app.er_case_context(p_encounter_id);
  if not (v_ctx->>'ok')::boolean then
    return v_ctx;
  end if;
  if v_ctx->'encounter'->>'current_acuity' is distinct from p_expected_acuity then
    return app_private.triage_fail('STALE', 'ข้อมูลเคสเปลี่ยนไปแล้ว ตรวจค่าล่าสุดแล้วเลือก ESI ใหม่', jsonb_build_object('card', v_ctx));
  end if;
  if not coalesce(p_confirmed, false) then
    return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนบันทึก',
                                   jsonb_build_object('confirm', jsonb_build_array('case'), 'card', v_ctx));
  end if;
  select triaged_at into v_last from app.triage_record where encounter_id = p_encounter_id order by seq desc limit 1;
  v_err := app_private.triage_time_error(p_triaged_at, greatest((v_ctx->'encounter'->>'arrived_at')::timestamptz, v_last));
  if v_err is not null then
    return app_private.triage_fail('INVALID_TIME', v_err);
  end if;
  v_rec := app_private.triage_append(p_encounter_id, p_esi, coalesce(p_triaged_at, clock_timestamp()),
    case when p_triaged_at is null then 'observed' else 'estimated' end, 'no_card', null, p_workstation_id, p_reason, null);
  return app_private.triage_success(v_rec, p_idempotency_key, v_hash,
    case when v_rec.previous_acuity is null then 'RECORDED' else 'RETRIAGED' end, v_ctx->>'card_label');
end;
$$;

-- ปิดใช้งานบัตรที่หายหรือชำรุด พร้อมบันทึกประวัติบัตร
create or replace function app_private.er_disable_card(p_card_id uuid, p_reason text, p_workstation_id text)
returns void language plpgsql as $$
begin
  update app.nfc_card set active = false where id = p_card_id and active;
  if found then
    insert into app.nfc_card_event (card_id, event_type, actor_id, old_value, new_value, note)
    values (p_card_id, 'card_disabled', app_private.current_actor_id(), 'active', 'disabled',
            p_reason || ' · ws=' || btrim(p_workstation_id));
  end if;
end;
$$;

-- เปลี่ยนบัตร: ปล่อยใบเดิมและผูกใบใหม่ใน transaction เดียว ไม่สร้างผลคัดกรองใหม่
create or replace function app.er_switch_card(
  p_workstation_id text, p_encounter_id uuid, p_new_card_uid text, p_expected_card_id uuid,
  p_reason text, p_confirmed boolean, p_idempotency_key text
)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('switch', p_encounter_id, app_private.nfc_normalize_uid(p_new_card_uid), p_expected_card_id, p_reason)::text);
  v_cached jsonb;
  v_ctx jsonb;
  v_new jsonb;
  v_new_id uuid;
  v_now timestamptz;
  v_actor uuid := app_private.current_actor_id();
  v_res jsonb;
begin
  if p_reason is null or p_reason not in ('lost', 'damaged', 'swap') then
    return app_private.triage_fail('BAD_REQUEST', 'ต้องระบุเหตุผลที่เปลี่ยนบัตร');
  end if;
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;

  -- ล็อกบัตรทั้งสองใบตามลำดับ id แล้วจึงล็อกเคส (ลำดับเดียวกับการแตะบัตรและการจำหน่าย)
  select id into v_new_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_new_card_uid);
  perform 1 from app.nfc_card where id in (v_new_id, p_expected_card_id) order by id for update;
  perform 1 from app.encounter where id = p_encounter_id for update;

  v_ctx := app.er_case_context(p_encounter_id);
  if not (v_ctx->>'ok')::boolean then
    return v_ctx;
  end if;
  if not (v_ctx->>'has_card')::boolean then
    return app_private.triage_fail('NO_CARD', 'เคสนี้ยังไม่มีบัตร ใช้ปุ่มเชื่อมบัตรแทน');
  end if;
  if (v_ctx->>'card_id')::uuid is distinct from p_expected_card_id then
    return app_private.triage_fail('STALE', 'บัตรของเคสนี้ถูกเปลี่ยนไปแล้ว ตรวจค่าล่าสุดก่อน', jsonb_build_object('card', v_ctx));
  end if;
  if v_new_id = p_expected_card_id then
    return app_private.triage_fail('SAME_CARD', 'นี่คือบัตรใบเดิม แตะบัตรใบใหม่ที่ว่าง');
  end if;
  v_new := app.triage_card_context(p_new_card_uid);
  if not (v_new->>'ok')::boolean then
    return v_new;
  end if;
  if v_new->'encounter' <> 'null'::jsonb then
    return app_private.triage_fail('CARD_IN_USE', 'บัตร ' || (v_new->>'card_label') || ' ใช้กับผู้ป่วยรายอื่นอยู่ แตะใบที่ว่าง');
  end if;
  if not coalesce(p_confirmed, false) then
    return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนเปลี่ยนบัตร',
                                   jsonb_build_object('confirm', jsonb_build_array('switch')));
  end if;

  v_now := clock_timestamp();
  update app.nfc_assignment set period = tstzrange(lower(period), v_now, '[)')
   where encounter_id = p_encounter_id and card_id = p_expected_card_id and upper_inf(period);
  -- รายการผูก HN ที่ห้องบัตรเปิดค้างด้วยบัตรเดิมใช้ต่อไม่ได้แล้ว
  update app.registration_binding_session
     set active = false, state = case when state = 'CARD_DETECTED' then 'CANCELLED' else state end
   where encounter_id = p_encounter_id and active;
  insert into app.nfc_assignment (card_id, encounter_id, period, assigned_by)
  values (v_new_id, p_encounter_id, tstzrange(v_now, null, '[)'), v_actor);
  if p_reason in ('lost', 'damaged') then
    perform app_private.er_disable_card(p_expected_card_id, p_reason, p_workstation_id);
  end if;
  perform app_private.log_encounter_event(p_encounter_id, 'card_replaced', v_actor, 'nfc_card', v_new_id,
    v_ctx->>'card_label', v_new->>'card_label', 'ws=' || btrim(p_workstation_id) || ' · reason=' || p_reason);

  v_res := jsonb_build_object('ok', true, 'outcome', 'CARD_SWITCHED', 'encounter_id', p_encounter_id,
    'old_card_label', v_ctx->>'card_label', 'card_label', v_new->>'card_label', 'reason', p_reason,
    'old_card_disabled', p_reason in ('lost', 'damaged'),
    'encounter', app_private.triage_encounter_json(p_encounter_id), 'request_hash', v_hash);
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || p_idempotency_key, v_actor, v_res);
  return v_res;
end;
$$;

-- จำหน่ายโดยเลือกเคส ถ้ามีบัตรผูกอยู่ต้องระบุว่าได้บัตรคืน (returned) หรือบัตรหาย/ชำรุด
create or replace function app.er_depart_by_case(
  p_workstation_id text, p_encounter_id uuid, p_disposition text, p_expected_card_id uuid, p_card_result text,
  p_note text, p_idempotency_key text, p_delay_reason text
)
returns jsonb language plpgsql as $$
declare
  v_disp text := lower(btrim(coalesce(p_disposition, '')));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_delay text := nullif(lower(btrim(coalesce(p_delay_reason, ''))), '');
  v_hash text := md5(jsonb_build_array('depart_case', p_encounter_id, v_disp, p_expected_card_id, p_card_result, v_note, v_delay)::text);
  v_cached jsonb;
  v_ctx jsonb;
  v_enc app.encounter;
  v_uid text;
  v_now timestamptz;
  v_los int;
  v_actor uuid := app_private.current_actor_id();
  v_res jsonb;
begin
  if v_disp not in ('discharge', 'admit', 'refer', 'opd', 'lwbs', 'dead', 'other') then
    return app_private.triage_fail('BAD_REQUEST', 'ประเภทการจำหน่ายไม่ถูกต้อง');
  end if;
  if v_delay is not null and v_delay not in (
    'wait_doctor', 'wait_lab_xray', 'wait_observe', 'wait_bed',
    'wait_refer', 'wait_pharmacy', 'wait_relative', 'other'
  ) then
    return app_private.triage_fail('BAD_REQUEST', 'สาเหตุความล่าช้าไม่ถูกต้อง');
  end if;
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;

  select uid into v_uid from app.nfc_card where id = p_expected_card_id for update;
  select * into v_enc from app.encounter where id = p_encounter_id for update;
  v_ctx := app.er_case_context(p_encounter_id);
  if not (v_ctx->>'ok')::boolean then
    return v_ctx;
  end if;
  if (v_ctx->>'card_id')::uuid is distinct from p_expected_card_id then
    return app_private.triage_fail('STALE', 'บัตรของเคสนี้ถูกเปลี่ยนไปแล้ว ตรวจค่าล่าสุดก่อน', jsonb_build_object('card', v_ctx));
  end if;

  if v_uid is not null then
    if p_card_result is null or p_card_result not in ('returned', 'lost', 'damaged') then
      return app_private.triage_fail('CARD_RESULT_REQUIRED', 'ระบุก่อนว่าได้บัตรคืนแล้ว หรือบัตรหาย');
    end if;
    -- ใช้ขั้นตอนจำหน่ายเดิมทั้งหมด (รวมกติกาเกิน 2 ชั่วโมง)
    v_res := app.triage_depart_by_card(p_workstation_id, v_uid, v_disp, p_encounter_id, v_note,
                                       p_idempotency_key || ':card', v_delay);
    if not (v_res->>'ok')::boolean then
      return v_res;
    end if;
    if p_card_result <> 'returned' then
      perform app_private.er_disable_card(p_expected_card_id, p_card_result, p_workstation_id);
    end if;
    v_res := v_res || jsonb_build_object('card_uid', case when p_card_result = 'returned' then v_uid end);
  else
    v_now := clock_timestamp();
    v_los := greatest(0, round(extract(epoch from (v_now - v_enc.arrived_at)) / 60.0)::int);
    if v_los >= 120 and v_delay is null then
      return app_private.triage_fail('DELAY_REASON_REQUIRED',
        'ผู้ป่วยอยู่ใน ER เกิน 2 ชั่วโมง (' || v_los || ' นาที) กรุณาเลือกสาเหตุที่ช้าก่อนจำหน่าย',
        jsonb_build_object('er_los_minutes', v_los));
    end if;
    update app.encounter set status = 'closed', departed_at = v_now, disposition = v_disp,
           delay_reason = v_delay, delay_note = v_note where id = p_encounter_id;
    perform app_private.log_encounter_event(p_encounter_id, 'er_departed', v_actor, 'encounter', p_encounter_id,
      v_enc.current_acuity, v_disp, concat_ws(' · ', 'ws=' || btrim(p_workstation_id), 'no_card', 'los=' || v_los || 'm', 'delay=' || v_delay, v_note));
    v_res := jsonb_build_object('ok', true, 'outcome', 'DEPARTED', 'encounter_id', p_encounter_id,
      'card_label', v_ctx->>'card_label', 'card_uid', null, 'disposition', v_disp, 'delay_reason', v_delay,
      'delay_note', v_note, 'arrived_at', v_enc.arrived_at, 'departed_at', v_now, 'er_los_minutes', v_los,
      'registration_status', v_enc.registration_status);
  end if;
  v_res := v_res || jsonb_build_object('card_result', case when v_uid is null then 'none' else p_card_result end, 'request_hash', v_hash);
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || p_idempotency_key, v_actor, v_res);
  return v_res;
end;
$$;

-- ยกเลิกการจำหน่ายของเคสที่ไม่มีบัตรให้ผูกกลับ (ไม่มีบัตรแต่แรก หรือบัตรหาย) ภายใน 15 นาที
-- เคสกลับมาอยู่ในรายการ "รอเชื่อมบัตร"; บัตรที่หายยังปิดใช้งานเหมือนเดิม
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

-- รายการล่าสุด: เคสที่เปิดอยู่แสดงเฉพาะบัตรที่ผูกจริงตอนนี้ (เคสที่ปิดแล้วแสดงใบสุดท้ายที่ใช้)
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
      'status', status, 'departed_at', departed_at, 'disposition', disposition) as j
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
