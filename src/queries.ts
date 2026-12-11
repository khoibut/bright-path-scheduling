import * as rules from "./rules";
import type * as T from "./types";

export interface SessionRow {
  session_id: string;
  date: string;
  start_min: number;
  duration_min: number;
  tutor_id: string;
  tutor_name: string;
  room: string;
  is_exam_pair: number;
  is_active: number;
  is_legacy_seed: number;
  [key: string]: SqlStorageValue;
}

export interface BookingRow {
  lesson_id: string;
  session_id: string;
  student: string;
  status: string;
  cancelled_at: string | null;
  note: string;
  created_at: string;
  updated_at: string;
  [key: string]: SqlStorageValue;
}

interface ChangeRow {
  change_id: number;
  lesson_id: string;
  affected_date: string;
  tutor_id: string;
  tutor_name: string;
  change_type: string;
  before_json: string | null;
  after_json: string | null;
  reason: string;
  changed_at: string;
  [key: string]: SqlStorageValue;
}

export function mapBooking(row: BookingRow): T.BookingView {
  return {
    lesson_id: row.lesson_id,
    session_id: row.session_id,
    student: row.student,
    status: row.status as T.BookingStatus,
    cancelled_at: row.cancelled_at,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function mapSession(row: SessionRow, bookings: T.BookingView[]): T.SessionView {
  return {
    session_id: row.session_id,
    date: row.date,
    start_time: rules.formatMinutes(row.start_min),
    end_time: rules.formatMinutes(row.start_min + row.duration_min),
    start_min: row.start_min,
    duration_min: row.duration_min as T.DurationMin,
    tutor_id: row.tutor_id,
    tutor_name: row.tutor_name,
    room: row.room as T.RoomId,
    is_exam_pair: row.is_exam_pair === 1,
    is_active: row.is_active === 1,
    is_legacy_seed: row.is_legacy_seed === 1,
    bookings,
  };
}

export function slotSnapshot(params: {
  date: string;
  startTime: string;
  durationMin: number;
  tutorId: string;
  room: string;
  student: string;
  status?: T.BookingStatus;
  isExamPair?: boolean;
}): string {
  return JSON.stringify({
    date: params.date,
    start_time: params.startTime,
    duration_min: params.durationMin,
    tutor_id: params.tutorId,
    room: params.room,
    student: params.student,
    ...(params.status !== undefined ? { status: params.status } : {}),
    ...(params.isExamPair !== undefined ? { is_exam_pair: params.isExamPair } : {}),
  });
}

export function countActiveBookings(sql: SqlStorage, sessionId: string): number {
  return sql
    .exec<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM bookings WHERE session_id = ? AND status != 'cancelled'",
      sessionId
    )
    .one().cnt;
}

export function nextLessonId(sql: SqlStorage): string {
  const row = sql
    .exec<{ max_id: number | null }>(
      "SELECT MAX(CAST(substr(lesson_id, 2) AS INTEGER)) AS max_id FROM bookings WHERE lesson_id GLOB 'L[0-9]*'"
    )
    .one();
  const next = (row.max_id ?? 0) + 1;
  return `L${String(next).padStart(3, "0")}`;
}

export function insertChange(
  sql: SqlStorage,
  params: {
    lessonId: string;
    affectedDate: string;
    tutorId: string;
    changeType: T.ChangeType;
    beforeJson: string | null;
    afterJson: string | null;
    reason: string;
    changedAt: string;
  }
): void {
  sql.exec(
    `INSERT INTO schedule_changes (lesson_id, affected_date, tutor_id, change_type, before_json, after_json, reason, changed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    params.lessonId,
    params.affectedDate,
    params.tutorId,
    params.changeType,
    params.beforeJson,
    params.afterJson,
    params.reason,
    params.changedAt
  );
}

export function fetchBookingAndSession(
  sql: SqlStorage,
  lessonId: string
): { booking: BookingRow; session: SessionRow } | null {
  const booking = sql
    .exec<BookingRow>("SELECT * FROM bookings WHERE lesson_id = ?", lessonId)
    .toArray()[0];
  if (!booking) return null;

  const session = sql
    .exec<SessionRow>(
      `SELECT s.*, t.tutor_name
       FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
       WHERE s.session_id = ?`,
      booking.session_id
    )
    .one();
  return { booking, session };
}

export function fetchSessionById(sql: SqlStorage, sessionId: string): T.SessionView | null {
  const row = sql
    .exec<SessionRow>(
      `SELECT s.*, t.tutor_name
       FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
       WHERE s.session_id = ?`,
      sessionId
    )
    .toArray()[0];
  if (!row) return null;

  const bookings = sql
    .exec<BookingRow>("SELECT * FROM bookings WHERE session_id = ? ORDER BY lesson_id", sessionId)
    .toArray()
    .map(mapBooking);
  return mapSession(row, bookings);
}

export function fetchSessionsWithBookings(sql: SqlStorage, date?: string): T.SessionView[] {
  const sessionRows = date
    ? sql
        .exec<SessionRow>(
          `SELECT s.*, t.tutor_name
           FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
           WHERE s.date = ?
           ORDER BY s.start_min, s.room, s.session_id`,
          date
        )
        .toArray()
    : sql
        .exec<SessionRow>(
          `SELECT s.*, t.tutor_name
           FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
           ORDER BY s.date, s.start_min, s.room, s.session_id`
        )
        .toArray();

  const bookingRows = date
    ? sql
        .exec<BookingRow>(
          `SELECT b.*
           FROM bookings b JOIN sessions s ON s.session_id = b.session_id
           WHERE s.date = ?
           ORDER BY b.lesson_id`,
          date
        )
        .toArray()
    : sql.exec<BookingRow>("SELECT * FROM bookings ORDER BY lesson_id").toArray();

  const bySession = new Map<string, T.BookingView[]>();
  for (const b of bookingRows) {
    const list = bySession.get(b.session_id) ?? [];
    list.push(mapBooking(b));
    bySession.set(b.session_id, list);
  }

  return sessionRows.map((s) => mapSession(s, bySession.get(s.session_id) ?? []));
}

export function fetchTutorLoads(sql: SqlStorage, date: string): T.TutorLoad[] {
  const tutors = sql
    .exec<T.Tutor & { [key: string]: SqlStorageValue }>(
      "SELECT tutor_id, tutor_name, subject, phone FROM tutors ORDER BY tutor_id"
    )
    .toArray();
  const counts = sql
    .exec<{ tutor_id: string; cnt: number }>(
      `SELECT tutor_id, COUNT(*) AS cnt
       FROM sessions
       WHERE date = ? AND is_active = 1
       GROUP BY tutor_id`,
      date
    )
    .toArray();
  const countMap = new Map(counts.map((c) => [c.tutor_id, c.cnt]));
  return tutors.map((t) => {
    const active = countMap.get(t.tutor_id) ?? 0;
    return {
      tutor_id: t.tutor_id,
      tutor_name: t.tutor_name,
      subject: t.subject,
      phone: t.phone,
      active_sessions: active,
      max_sessions: rules.MAX_TUTOR_SESSIONS_PER_DAY,
      over_limit: active > rules.MAX_TUTOR_SESSIONS_PER_DAY,
    };
  });
}

export function fetchChanges(
  sql: SqlStorage,
  date?: string,
  tutorId?: string | null
): T.ScheduleChange[] {
  let query = `SELECT c.*, t.tutor_name
               FROM schedule_changes c
               JOIN tutors t ON t.tutor_id = c.tutor_id`;
  const clauses: string[] = [];
  const args: SqlStorageValue[] = [];
  if (date) {
    clauses.push("c.affected_date = ?");
    args.push(date);
  }
  if (tutorId) {
    clauses.push("c.tutor_id = ?");
    args.push(tutorId);
  }
  if (clauses.length > 0) {
    query += ` WHERE ${clauses.join(" AND ")}`;
  }
  query += " ORDER BY c.change_id DESC";

  return sql
    .exec<ChangeRow>(query, ...args)
    .toArray()
    .map((c) => ({
      change_id: c.change_id,
      lesson_id: c.lesson_id,
      affected_date: c.affected_date,
      tutor_id: c.tutor_id,
      tutor_name: c.tutor_name,
      change_type: c.change_type as T.ChangeType,
      before_json: c.before_json,
      after_json: c.after_json,
      reason: c.reason,
      changed_at: c.changed_at,
    }));
}
