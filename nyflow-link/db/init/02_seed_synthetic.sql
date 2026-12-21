-- Synthetic demo seed for NYCare Registration Link V1 (NOT real patient data)

insert into app.app_user (id, display_name, role)
values ('00000000-0000-4000-8000-000000000001', 'เจ้าหน้าที่ห้องบัตร (ทดสอบ)', 'nurse')
on conflict (id) do nothing;

insert into app.nfc_card (uid, label) values
  ('07B84E77', 'NFC-ER-001'),
  ('AA11BB22', 'NFC-ER-002'),
  ('CC33DD44', 'NFC-ER-003'),  -- บัตรว่าง สำหรับทดสอบหน้าคัดกรอง
  ('EE55FF66', 'NFC-ER-004')
on conflict (uid) do nothing;

-- Synthetic HIS patients & today's visits
insert into app.his_patient (hn, title, first_name, last_name, birthdate, sex) values
  ('000012345', 'นาย', 'ทดสอบ', 'หนึ่ง', '1985-04-12', 'male'),
  ('000054321', 'นางสาว', 'สมมติ', 'สองวิสิท', '1992-09-23', 'female'),
  ('000099999', 'เด็กชาย', 'ตัวอย่าง', 'สาม', '2018-01-15', 'male')
on conflict (hn) do nothing;

insert into app.his_visit (vn, hn, service_point, visit_type, registered_at) values
  ('VN691220001', '000012345', 'ER', 'ER', now() - interval '12 minutes'),
  ('VN691220002', '000054321', 'ER', 'ER', now() - interval '8 minutes'),
  ('VN691220003', '000054321', 'OPD อายุรกรรม', 'OPD', now() - interval '25 minutes'),
  ('VN691220004', '000099999', 'OPD กุมารเวชกรรม', 'OPD', now() - interval '5 minutes')
on conflict (vn) do nothing;

-- Pre-open two temporary ER visits assigned to our test NFC cards
do $$
begin
  if not exists (select 1 from app.nfc_assignment where upper_inf(period)) then
    perform app.registration_open_temporary_visit('07B84E77', 'er', now() - interval '15 minutes');
    perform app.registration_open_temporary_visit('AA11BB22', 'er', now() - interval '10 minutes');
    update app.encounter set current_acuity = 'ESI-2' where current_location = 'er' and current_acuity is null;
  end if;
end $$;
