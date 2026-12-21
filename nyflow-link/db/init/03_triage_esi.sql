-- NYFlow Link: ER triage (ESI chosen by the nurse on the web page + existing NFC reader)
-- รันซ้ำได้ ใช้ได้ทั้งฐานใหม่ (ทำงานเองหลัง 01, 02) และฐานเดิม (ดูคำสั่งใน README)
-- ไม่แก้ RPC เดิมของห้องบัตร ไม่อ่านหรือเขียน HIWIN และไม่ตัดสิน ESI ให้อัตโนมัติ

begin;

-- ผู้บันทึกสมมติสำหรับหน้าคัดกรอง จนกว่าจะมีระบบเข้าสู่ระบบรายบุคคล
insert into app.app_user (id, display_name, role)
values ('00000000-0000-4000-8000-000000000002', 'พยาบาลคัดกรอง ER (ทดสอบ)', 'nurse')
on conflict (id) do nothing;

create sequence if not exists app.triage_temp_code_seq;

alter table app.encounter add column if not exists arrived_time_quality text not null default 'observed'
  constraint encounter_arrived_time_quality_check check (arrived_time_quality in ('observed', 'estimated', 'backfilled'));
alter table app.encounter add column if not exists temp_code text unique;       -- รหัสชั่วคราวของเคสที่ยังไม่มีบัตร เช่น T-0001
alter table app.encounter add column if not exists bed_label text
  constraint encounter_bed_label_check check (length(bed_label) <= 40);        -- เตียง/จุด เท่านั้น ห้ามใส่ชื่อหรือ HN
alter table app.encounter add column if not exists merged_into uuid references app.encounter(id);

-- ============================================================
-- ประวัติคัดกรองแบบเพิ่มอย่างเดียว
-- ============================================================
create table if not exists app.triage_record (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  encounter_id uuid not null references app.encounter(id),
  esi smallint not null check (esi between 1 and 5),
  previous_acuity text,                       -- ค่าเดิมก่อนบันทึก (null = คัดกรองครั้งแรก)
  triaged_at timestamptz not null,            -- เวลาคัดกรอง
  time_quality text not null check (time_quality in ('observed', 'estimated', 'backfilled')),
  method text not null check (method in ('card', 'no_card', 'merged')),
  card_id uuid references app.nfc_card(id),
  workstation_id text not null check (length(btrim(workstation_id)) > 0),
  reason text check (length(reason) <= 200),
  source_record_id uuid references app.triage_record(id),
  actor_id uuid not null references app.app_user(id),
  recorded_at timestamptz not null default clock_timestamp()
);
create index if not exists triage_record_encounter_idx on app.triage_record (encounter_id, seq desc);

create or replace function app_private.triage_record_append_only()
returns trigger language plpgsql as $$
begin
  raise exception 'triage_record is append-only' using errcode = '55000';
end;
$$;

create or replace trigger triage_record_no_change
  before update or delete on app.triage_record
  for each row execute function app_private.triage_record_append_only();
create or replace trigger triage_record_no_truncate
  before truncate on app.triage_record
  for each statement execute function app_private.triage_record_append_only();

-- ============================================================
-- Helpers
-- ============================================================
create or replace function app_private.triage_fail(p_outcome text, p_message text, p_extra jsonb default '{}')
returns jsonb language sql immutable as $$
  select jsonb_build_object('ok', false, 'outcome', p_outcome, 'message', p_message) || p_extra;
$$;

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
               'time_quality', t.time_quality, 'reason', t.reason) order by t.seq desc)
        from app.triage_record t where t.encounter_id = e.id), '[]'::jsonb)
  )
  from app.encounter e where e.id = p_encounter_id;
$$;

-- คืนคำตอบเดิมเมื่อส่งซ้ำ; รหัสเดียวกันแต่เนื้อหาต่างกันถือว่าผิด
create or replace function app_private.triage_idempotent_reply(p_key text, p_request_hash text)
returns jsonb language plpgsql as $$
declare
  v_cached jsonb;
begin
  if btrim(coalesce(p_key, '')) = '' then
    raise exception 'idempotency_key is required' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('triage:' || p_key, 0));
  select response into v_cached from app.registration_idempotency where idempotency_key = 'triage:' || p_key;
  if v_cached is null then
    return null;
  end if;
  if v_cached->>'request_hash' is distinct from p_request_hash then
    return app_private.triage_fail('DUPLICATE_REQUEST', 'รายการนี้ถูกบันทึกจากอีกหน้าจอแล้ว กรุณาแตะบัตรใหม่เพื่อดูค่าล่าสุด');
  end if;
  return v_cached || jsonb_build_object('replayed', true);
end;
$$;

-- ตรวจเวลาที่พยาบาลระบุย้อนหลัง; คืนข้อความผิดพลาด หรือ null ถ้าใช้ได้
create or replace function app_private.triage_time_error(p_at timestamptz, p_not_before timestamptz)
returns text language sql stable as $$
  select case
    when p_at is null then null
    when p_at > clock_timestamp() + interval '1 minute' then 'เวลาคัดกรองอยู่ในอนาคต'
    when p_at < clock_timestamp() - interval '24 hours' then 'บันทึกย้อนหลังได้ไม่เกิน 24 ชั่วโมง'
    when p_at < p_not_before then 'เวลาคัดกรองอยู่ก่อนเวลามาถึงหรือก่อนการคัดกรองครั้งล่าสุด'
  end;
$$;

-- เพิ่มประวัติ 1 แถว + ปรับค่าปัจจุบัน + audit ใน transaction เดียว (เวลามาถึงไม่ถูกแตะ)
create or replace function app_private.triage_append(
  p_encounter_id uuid, p_esi int, p_triaged_at timestamptz, p_time_quality text, p_method text,
  p_card_id uuid, p_workstation_id text, p_reason text, p_source_record_id uuid
)
returns app.triage_record language plpgsql as $$
declare
  v_old text;
  v_rec app.triage_record;
  v_actor uuid := app_private.current_actor_id();
begin
  select current_acuity into v_old from app.encounter where id = p_encounter_id for update;

  insert into app.triage_record (encounter_id, esi, previous_acuity, triaged_at, time_quality, method,
                                 card_id, workstation_id, reason, source_record_id, actor_id)
  values (p_encounter_id, p_esi, v_old, p_triaged_at, p_time_quality, p_method,
          p_card_id, btrim(p_workstation_id), nullif(btrim(p_reason), ''), p_source_record_id, v_actor)
  returning * into v_rec;

  update app.encounter set current_acuity = 'ESI-' || p_esi where id = p_encounter_id;

  perform app_private.log_encounter_event(
    p_encounter_id, case when v_old is null then 'triage_recorded' else 'triage_changed' end,
    v_actor, 'triage_record', v_rec.id, v_old, 'ESI-' || p_esi,
    concat_ws(' · ', 'ws=' || v_rec.workstation_id, 'time=' || p_time_quality, 'method=' || p_method, 'reason=' || v_rec.reason)
  );
  return v_rec;
end;
$$;

create or replace function app_private.triage_success(p_rec app.triage_record, p_key text, p_request_hash text, p_outcome text, p_card_label text)
returns jsonb language plpgsql as $$
declare
  v_res jsonb;
begin
  v_res := jsonb_build_object(
    'ok', true, 'outcome', p_outcome, 'triage_id', p_rec.id, 'encounter_id', p_rec.encounter_id,
    'esi', p_rec.esi, 'previous_acuity', p_rec.previous_acuity,
    'triaged_at', p_rec.triaged_at, 'time_quality', p_rec.time_quality, 'recorded_at', p_rec.recorded_at,
    'card_label', p_card_label, 'request_hash', p_request_hash,
    'encounter', app_private.triage_encounter_json(p_rec.encounter_id)
  );
  insert into app.registration_idempotency (idempotency_key, actor_id, response)
  values ('triage:' || p_key, p_rec.actor_id, v_res);
  return v_res;
end;
$$;

-- ============================================================
-- RPC: ข้อมูลบัตรที่แตะ (อ่านอย่างเดียว ไม่เปิด session ห้องบัตร)
-- ============================================================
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
    'ok', true, 'card_uid', v_card.uid, 'card_label', v_card.label,
    'encounter', case when v_enc.id is null then null else app_private.triage_encounter_json(v_enc.id) end
  );
end;
$$;

-- ============================================================
-- RPC: บันทึก ESI ด้วยบัตร (คัดกรองครั้งแรก หรือคัดกรองซ้ำ)
-- p_expected_* คือค่าที่หน้าจอแสดงอยู่ ถ้าฐานเปลี่ยนไปแล้วจะไม่บันทึก
-- ============================================================
create or replace function app.triage_record_by_card(
  p_workstation_id text, p_card_uid text, p_esi int,
  p_expected_encounter_id uuid, p_expected_acuity text, p_confirmed boolean,
  p_reason text, p_triaged_at timestamptz, p_idempotency_key text
)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('card', app_private.nfc_normalize_uid(p_card_uid), p_esi, nullif(btrim(p_reason), ''), p_triaged_at)::text);
  v_cached jsonb;
  v_ctx jsonb;
  v_enc jsonb;
  v_enc_id uuid;
  v_card_id uuid;
  v_last timestamptz;
  v_err text;
  v_need text[];
  v_at timestamptz;
  v_rec app.triage_record;
begin
  if p_esi is null or p_esi not between 1 and 5 then
    raise exception 'esi must be between 1 and 5' using errcode = '22023';
  end if;
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;

  -- ล็อกบัตรก่อนอ่านสถานะ กันสองหน้าจอเปิดรายการซ้อนกัน
  select id into v_card_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid) for update;
  perform 1 from app.encounter e join app.nfc_assignment a on a.encounter_id = e.id
    where a.card_id = v_card_id and upper_inf(a.period) for update of e;
  v_ctx := app.triage_card_context(p_card_uid);
  if not (v_ctx->>'ok')::boolean then
    return v_ctx;
  end if;
  v_enc := nullif(v_ctx->'encounter', 'null'::jsonb);
  v_enc_id := (v_enc->>'id')::uuid;

  if v_enc_id is distinct from p_expected_encounter_id or v_enc->>'current_acuity' is distinct from p_expected_acuity then
    return app_private.triage_fail('STALE', 'ข้อมูลบัตรเปลี่ยนไปแล้ว ตรวจค่าล่าสุดแล้วเลือก ESI ใหม่', jsonb_build_object('card', v_ctx));
  end if;

  if v_enc_id is not null then
    v_need := array_remove(array[
      case when v_enc->>'current_acuity' is not null then 'retriage' end,
      case when (v_enc->>'is_old')::boolean then 'old_visit' end,
      case when (v_enc->>'is_other_location')::boolean then 'other_location' end], null);
    if cardinality(v_need) > 0 and not coalesce(p_confirmed, false) then
      return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนบันทึก',
                                     jsonb_build_object('confirm', v_need, 'card', v_ctx));
    end if;
    select triaged_at into v_last from app.triage_record where encounter_id = v_enc_id order by seq desc limit 1;
  end if;

  v_err := app_private.triage_time_error(p_triaged_at, greatest((v_enc->>'arrived_at')::timestamptz, v_last));
  if v_err is not null then
    return app_private.triage_fail('INVALID_TIME', v_err);
  end if;
  v_at := coalesce(p_triaged_at, clock_timestamp());

  if v_enc_id is null then
    -- บัตรว่าง: เปิด Temporary Visit ด้วย RPC เดิม; เวลามาถึงจริงไม่ทราบ จึงระบุเป็นประมาณการ
    v_enc_id := (app.registration_open_temporary_visit(p_card_uid, 'er', v_at)->>'encounter_id')::uuid;
    update app.encounter set arrived_time_quality = 'estimated' where id = v_enc_id;
  end if;

  v_rec := app_private.triage_append(v_enc_id, p_esi, v_at,
    case when p_triaged_at is null then 'observed' else 'estimated' end,
    'card', v_card_id, p_workstation_id, p_reason, null);
  return app_private.triage_success(v_rec, p_idempotency_key, v_hash,
    case when v_rec.previous_acuity is null then 'RECORDED' else 'RETRIAGED' end, v_ctx->>'card_label');
end;
$$;

-- ============================================================
-- RPC: บันทึก ESI ทันทีโดยไม่มีบัตร (เคสเร่งด่วน) แล้วเชื่อมบัตรภายหลัง
-- ============================================================
create or replace function app.triage_record_without_card(
  p_workstation_id text, p_esi int, p_bed_label text, p_triaged_at timestamptz, p_idempotency_key text
)
returns jsonb language plpgsql as $$
declare
  v_hash text := md5(jsonb_build_array('no_card', p_esi, nullif(btrim(p_bed_label), ''), p_triaged_at)::text);
  v_cached jsonb;
  v_err text := app_private.triage_time_error(p_triaged_at, null);
  v_at timestamptz := coalesce(p_triaged_at, clock_timestamp());
  v_enc_id uuid;
  v_rec app.triage_record;
begin
  if p_esi is null or p_esi not between 1 and 5 then
    raise exception 'esi must be between 1 and 5' using errcode = '22023';
  end if;
  v_cached := app_private.triage_idempotent_reply(p_idempotency_key, v_hash);
  if v_cached is not null then
    return v_cached;
  end if;
  if v_err is not null then
    return app_private.triage_fail('INVALID_TIME', v_err);
  end if;

  insert into app.encounter (current_location, arrived_at, arrived_time_quality, temp_code, bed_label)
  values ('er', v_at, 'estimated', 'T-' || to_char(nextval('app.triage_temp_code_seq'), 'FM99990000'), nullif(btrim(p_bed_label), ''))
  returning id into v_enc_id;
  perform app_private.log_encounter_event(v_enc_id, 'temporary_visit_opened', app_private.current_actor_id(),
    'encounter', v_enc_id, null, 'temporary', 'no_card · arrived_at estimated');

  v_rec := app_private.triage_append(v_enc_id, p_esi, v_at,
    case when p_triaged_at is null then 'observed' else 'estimated' end,
    'no_card', null, p_workstation_id, null, null);
  return app_private.triage_success(v_rec, p_idempotency_key, v_hash, 'RECORDED_NO_CARD', null);
end;
$$;

-- ============================================================
-- RPC: เชื่อมบัตรย้อนหลังกับเคสที่บันทึกโดยไม่มีบัตร
-- บัตรว่าง: ผูกกับเคสนั้น | บัตรที่จุดแรกรับเปิดไว้แล้วแต่ยังไม่มี ESI: ยืนยันแล้วรวมเข้ารายการของบัตร
-- ============================================================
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

-- ============================================================
-- RPC: รายการล่าสุด + เคสที่รอเชื่อมบัตร (ไม่คืนชื่อ HN หรือ VN)
-- ============================================================
create or replace function app.triage_recent(p_limit int default 15)
returns jsonb language sql stable as $$
  with latest as (
    select t.*, e.temp_code, e.bed_label, e.registration_status, e.status, e.arrived_at,
           (select c.label from app.nfc_assignment a join app.nfc_card c on c.id = a.card_id
             where a.encounter_id = e.id order by lower(a.period) desc limit 1) as card_label,
           (select count(*) from app.triage_record x where x.encounter_id = e.id) as times
      from (select distinct on (encounter_id) * from app.triage_record order by encounter_id, seq desc) t
      join app.encounter e on e.id = t.encounter_id
     where e.merged_into is null
  ), item as (
    select seq, (card_label is null and status = 'open') as waiting, jsonb_build_object(
      'encounter_id', encounter_id, 'esi', esi, 'previous_acuity', previous_acuity, 'triaged_at', triaged_at,
      'time_quality', time_quality, 'reason', reason, 'times', times, 'card_label', card_label,
      'temp_code', temp_code, 'bed_label', bed_label, 'registration_status', registration_status) as j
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
