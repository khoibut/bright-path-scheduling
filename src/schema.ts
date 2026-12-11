export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tutors (
    tutor_id TEXT PRIMARY KEY,
    tutor_name TEXT NOT NULL,
    subject TEXT NOT NULL,
    phone TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    start_min INTEGER NOT NULL CHECK (start_min >= 480 AND start_min < 1320),
    duration_min INTEGER NOT NULL CHECK (duration_min IN (60, 90)),
    tutor_id TEXT NOT NULL REFERENCES tutors(tutor_id),
    room TEXT NOT NULL CHECK (room IN ('R1', 'R2', 'R3', 'R4', 'R5', 'R6')),
    is_exam_pair INTEGER NOT NULL DEFAULT 0 CHECK (is_exam_pair IN (0, 1)),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    is_legacy_seed INTEGER NOT NULL DEFAULT 0 CHECK (is_legacy_seed IN (0, 1)),
    CHECK (start_min + duration_min <= 1320),
    CHECK (is_legacy_seed = 1 OR strftime('%w', date) != '1')
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_room_start_unique
    ON sessions(room, date, start_min)
    WHERE is_active = 1 AND is_legacy_seed = 0`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_tutor_start_unique
    ON sessions(tutor_id, date, start_min)
    WHERE is_active = 1 AND is_legacy_seed = 0`,

  `CREATE INDEX IF NOT EXISTS idx_sessions_date
    ON sessions(date, start_min)`,

  `CREATE TABLE IF NOT EXISTS bookings (
    lesson_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    student TEXT NOT NULL CHECK (length(trim(student)) > 0),
    status TEXT NOT NULL CHECK (status IN ('booked', 'cancelled', 'no_show')),
    cancelled_at TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (status = 'cancelled' AND cancelled_at IS NOT NULL) OR
      (status != 'cancelled' AND cancelled_at IS NULL)
    )
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_session_student_unique
    ON bookings(session_id, student)
    WHERE status != 'cancelled'`,

  `CREATE INDEX IF NOT EXISTS idx_bookings_session
    ON bookings(session_id)`,

  `CREATE TABLE IF NOT EXISTS schedule_changes (
    change_id INTEGER PRIMARY KEY AUTOINCREMENT,
    lesson_id TEXT NOT NULL REFERENCES bookings(lesson_id),
    affected_date TEXT NOT NULL CHECK (affected_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    tutor_id TEXT NOT NULL REFERENCES tutors(tutor_id),
    change_type TEXT NOT NULL CHECK (change_type IN ('added', 'moved', 'cancelled', 'no_show')),
    before_json TEXT,
    after_json TEXT,
    reason TEXT NOT NULL DEFAULT '',
    changed_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_schedule_changes_date
    ON schedule_changes(affected_date, change_id)`,
];
