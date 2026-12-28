-- เหตุผลเมื่ออยู่ใน ER เกิน 2 ชั่วโมง: เพิ่ม "ลืมกดจำหน่าย" (forgot_depart) แยกจากการรอจริง และ "อื่นๆ" ต้องมีรายละเอียด
-- "รอปรึกษาแพทย์รับ Refer" (wait_refer_accept) แยกจาก "รอแพทย์ตรวจ" (wait_doctor) แถว wait_doctor ก่อนรุ่นนี้ยังปนกันอยู่และแยกย้อนหลังไม่ได้
-- แถวเดิมทุกแถวใช้ได้เหมือนเดิม รวม "อื่นๆ" ที่ไม่มีรายละเอียดซึ่งบันทึกไว้ก่อนรุ่นนี้ และรันไฟล์นี้ซ้ำได้

begin;

alter table app.encounter drop constraint if exists encounter_delay_reason_check;
alter table app.encounter add constraint encounter_delay_reason_check check (
  delay_reason is null or delay_reason in (
    'wait_doctor', 'wait_lab_xray', 'wait_observe', 'wait_bed',
    'wait_refer_accept', 'wait_refer', 'wait_pharmacy', 'wait_relative', 'forgot_depart', 'other'
  )
);

-- กติกาเดียวสำหรับจำหน่ายด้วยบัตรและจำหน่ายจากรายการเคส คืน null เมื่อผ่าน (triage.html ตรวจแบบเดียวกันก่อนส่ง)
create or replace function app_private.er_delay_problem(p_delay text, p_note text, p_los_min int)
returns jsonb language plpgsql stable as $$
declare
  v_los jsonb := jsonb_build_object('er_los_minutes', p_los_min);
begin
  if p_delay is null and p_los_min >= 120 then
    return app_private.triage_fail('DELAY_REASON_REQUIRED',
      'ผู้ป่วยอยู่ใน ER เกิน 2 ชั่วโมง (' || p_los_min || ' นาที) กรุณาเลือกสาเหตุที่ช้าก่อนจำหน่าย', v_los);
  end if;
  if p_delay is not null and p_delay not in (
    'wait_doctor', 'wait_lab_xray', 'wait_observe', 'wait_bed',
    'wait_refer_accept', 'wait_refer', 'wait_pharmacy', 'wait_relative', 'forgot_depart', 'other'
  ) then
    return app_private.triage_fail('BAD_REQUEST', 'สาเหตุความล่าช้าไม่ถูกต้อง');
  end if;
  -- "." หรือ "-" ไม่ใช่รายละเอียด ต้องมีตัวอักษรอย่างน้อย 2 ตัว
  if p_delay = 'other' and coalesce(p_note, '') !~ '[A-Za-zก-ฮ].*[A-Za-zก-ฮ]' then
    return app_private.triage_fail('DELAY_NOTE_REQUIRED', 'เลือก «อื่นๆ» ต้องพิมพ์รายละเอียดสั้นๆ ว่าติดอะไรก่อนจำหน่าย', v_los);
  end if;
  if p_note ~ '[0-9๐-๙]{5}' then
    return app_private.triage_fail('DELAY_NOTE_NUMBER', 'รายละเอียดมีเลขยาวคล้าย HN หรือเบอร์โทร กรุณาลบเลขออกก่อนจำหน่าย', v_los);
  end if;
  return null;
end;
$$;

-- เหมือนใน 06 ยกเว้นใช้กติกาด้านบน
create or replace function app.triage_depart_by_card(
  p_workstation_id text,
  p_card_uid text,
  p_disposition text,
  p_expected_encounter_id uuid,
  p_note text default null,
  p_idempotency_key text default null,
  p_delay_reason text default null
)
returns jsonb language plpgsql as $$
declare
  v_ws text := btrim(coalesce(p_workstation_id, ''));
  v_disp text := lower(btrim(coalesce(p_disposition, '')));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_delay text := nullif(lower(btrim(coalesce(p_delay_reason, ''))), '');
  v_key text := coalesce(nullif(btrim(coalesce(p_idempotency_key, '')), ''), gen_random_uuid()::text);
  v_hash text := md5(jsonb_build_array('depart', app_private.nfc_normalize_uid(p_card_uid), v_disp, p_expected_encounter_id, v_note, v_delay)::text);
  v_cached jsonb;
  v_card app.nfc_card%rowtype;
  v_asgn app.nfc_assignment%rowtype;
  v_enc app.encounter%rowtype;
  v_now timestamptz := clock_timestamp();
  v_los_min int;
  v_actor uuid := app_private.current_actor_id();
  v_resp jsonb;
begin
  if v_ws = '' then
    return app_private.triage_fail('BAD_REQUEST', 'ต้องระบุ workstation_id');
  end if;
  if v_disp not in ('discharge', 'admit', 'refer', 'opd', 'lwbs', 'dead', 'other') then
    return app_private.triage_fail('BAD_REQUEST', 'ประเภทการจำหน่ายไม่ถูกต้อง');
  end if;

  v_cached := app_private.triage_idempotent_reply(v_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_card
    from app.nfc_card
   where uid = app_private.nfc_normalize_uid(p_card_uid)
     for update;
  if v_card.id is null then
    return app_private.triage_fail('UNKNOWN_CARD', 'ไม่พบบัตรนี้ในทะเบียน');
  end if;

  select a.* into v_asgn
    from app.nfc_assignment a
   where a.card_id = v_card.id
     and upper_inf(a.period)
     for update;
  if v_asgn.id is null then
    return app_private.triage_fail('CARD_FREE', 'บัตรนี้ว่างอยู่แล้ว ไม่มีรายการที่ต้องจำหน่าย');
  end if;

  select * into v_enc
    from app.encounter
   where id = v_asgn.encounter_id
     for update;

  if v_enc.id is distinct from p_expected_encounter_id then
    return app_private.triage_fail('STALE', 'ข้อมูลบัตรเปลี่ยนไปแล้ว กรุณาแตะบัตรใหม่',
      jsonb_build_object('card', app.triage_card_context(p_card_uid)));
  end if;

  if v_enc.status <> 'open' then
    return app_private.triage_fail('ALREADY_CLOSED', 'รายการนี้ถูกจำหน่ายไปแล้ว');
  end if;

  v_los_min := greatest(0, round(extract(epoch from (v_now - v_enc.arrived_at)) / 60.0)::int);

  v_resp := app_private.er_delay_problem(v_delay, v_note, v_los_min);
  if v_resp is not null then
    return v_resp;
  end if;

  update app.nfc_assignment
     set period = tstzrange(lower(period), v_now, '[)')
   where id = v_asgn.id;

  update app.registration_binding_session
     set active = false,
         state = case when state = 'CARD_DETECTED' then 'CANCELLED' else state end
   where encounter_id = v_enc.id
     and active;

  update app.encounter
     set status = 'closed',
         departed_at = v_now,
         disposition = v_disp,
         delay_reason = v_delay,
         delay_note = v_note
   where id = v_enc.id;

  perform app_private.log_encounter_event(
    v_enc.id,
    'er_departed',
    v_actor,
    'encounter',
    v_enc.id,
    v_enc.current_acuity,
    v_disp,
    'ws=' || v_ws || ' · card=' || v_card.label || ' · los=' || v_los_min || 'm'
      || coalesce(' · delay=' || v_delay, '')
      || coalesce(' · ' || v_note, '')
  );

  v_resp := jsonb_build_object(
    'ok', true,
    'outcome', 'DEPARTED',
    'encounter_id', v_enc.id,
    'card_label', v_card.label,
    'disposition', v_disp,
    'delay_reason', v_delay,
    'delay_note', v_note,
    'arrived_at', v_enc.arrived_at,
    'departed_at', v_now,
    'er_los_minutes', v_los_min,
    'registration_status', v_enc.registration_status,
    'request_hash', v_hash
  );

  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || v_key, v_actor, v_resp)
  on conflict (idempotency_key) do nothing;

  return v_resp;
end;
$$;

-- เหมือนใน 10 ยกเว้นใช้กติกาด้านบน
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
    v_res := app_private.er_delay_problem(v_delay, v_note, v_los);
    if v_res is not null then
      return v_res;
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

commit;
