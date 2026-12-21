-- NYFlow Link - Undo ER Departure (within 15 minutes if NFC card is still available)
-- Safely reopens an accidentally closed ER encounter, re-assigns the NFC card, and writes an audit event.

begin;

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

commit;
