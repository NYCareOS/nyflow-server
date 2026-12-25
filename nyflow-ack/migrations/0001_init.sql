-- ไม่มีข้อมูลผู้ป่วย เก็บแค่คนที่ลงทะเบียนกับการกดรับทราบ
CREATE TABLE people (
  id TEXT PRIMARY KEY,            -- เลขคำเชิญ ใช้ได้ครั้งเดียว
  subject_hash TEXT NOT NULL,     -- แฮชของรหัสผู้ใช้ LINE ไม่เก็บรหัสตรงๆ
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,           -- เช่น IPD หรือ INFRA คั่นด้วย ,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX people_active ON people (subject_hash) WHERE revoked_at IS NULL;
CREATE TABLE acks (
  incident_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES people (id),
  scope TEXT NOT NULL,
  pressed_at INTEGER NOT NULL,
  result TEXT NOT NULL DEFAULT 'waiting' CHECK (result IN ('waiting', 'ok', 'closed', 'refused')),
  done_at INTEGER,
  PRIMARY KEY (incident_id, person_id)
);
CREATE INDEX acks_waiting ON acks (pressed_at) WHERE result = 'waiting';
