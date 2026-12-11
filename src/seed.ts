import * as queries from "./queries";
import * as rules from "./rules";
import type * as T from "./types";

export class SeedValidationError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function seedDatabase(
  sql: SqlStorage,
  tutorsCsv: string,
  lessonsCsv: string
): T.SeedSummary {
  sql.exec("DELETE FROM schedule_changes");
  sql.exec("DELETE FROM bookings");
  sql.exec("DELETE FROM sessions");
  sql.exec("DELETE FROM tutors");

  const tutorRows = rules.parseCsv(tutorsCsv);
  for (const t of tutorRows) {
    sql.exec(
      "INSERT INTO tutors (tutor_id, tutor_name, subject, phone) VALUES (?, ?, ?, ?)",
      t.tutor_id,
      t.tutor_name,
      t.subject,
      t.phone
    );
  }

  const lessonRows = rules.parseCsv(lessonsCsv);
  const groups = new Map<string, typeof lessonRows>();
  for (const row of lessonRows) {
    const isExamPairNote = row.note.toLowerCase().includes("exam pair");
    const key = isExamPairNote
      ? `EXAM|${row.date}|${row.start_time}|${row.duration_min}|${row.tutor_id}|${row.room}`
      : `SINGLE|${row.lesson_id}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  let sessionsLoaded = 0;
  let bookingsLoaded = 0;

  for (const [, rows] of groups) {
    const first = rows[0];
    const sessionId = `S-${first.lesson_id}`;
    const startMin = rules.parseTimeToMinutes(first.start_time);
    if (startMin === null) {
      throw new SeedValidationError(`Bad seed time on ${first.lesson_id}`);
    }
    const durationMin = Number(first.duration_min);
    const isExamPair =
      rows.length > 1 || first.note.toLowerCase().includes("exam pair") ? 1 : 0;
    const isActive = rows.some((r) => r.status !== "cancelled") ? 1 : 0;

    sql.exec(
      `INSERT INTO sessions (session_id, date, start_min, duration_min, tutor_id, room, is_exam_pair, is_active, is_legacy_seed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      sessionId,
      first.date,
      startMin,
      durationMin,
      first.tutor_id,
      first.room,
      isExamPair,
      isActive
    );
    sessionsLoaded++;

    for (const r of rows) {
      const status = r.status as T.BookingStatus;
      const cancelledAt = status === "cancelled" ? r.cancelled_at : null;
      const createdAt = `${r.date}T00:00:00+07:00`;
      const updatedAt = cancelledAt ?? createdAt;

      sql.exec(
        `INSERT INTO bookings (lesson_id, session_id, student, status, cancelled_at, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        r.lesson_id,
        sessionId,
        r.student,
        status,
        cancelledAt,
        r.note,
        createdAt,
        updatedAt
      );
      bookingsLoaded++;

      if (status === "cancelled" && cancelledAt && rules.isAfterCutoff(cancelledAt, r.date)) {
        queries.insertChange(sql, {
          lessonId: r.lesson_id,
          affectedDate: r.date,
          tutorId: r.tutor_id,
          changeType: "cancelled",
          beforeJson: queries.slotSnapshot({
            date: r.date,
            startTime: r.start_time,
            durationMin: Number(r.duration_min),
            tutorId: r.tutor_id,
            room: r.room,
            student: r.student,
            status: "booked",
          }),
          afterJson: JSON.stringify({
            status: "cancelled",
            cancelled_at: cancelledAt,
            session_freed: isActive === 0,
          }),
          reason: r.note || "Cancelled after 16:00 cut-off",
          changedAt: cancelledAt,
        });
      }
    }
  }

  const allSessions = queries.fetchSessionsWithBookings(sql);
  const allChanges = queries.fetchChanges(sql);
  return {
    tutors_loaded: tutorRows.length,
    sessions_loaded: sessionsLoaded,
    bookings_loaded: bookingsLoaded,
    post_cutoff_changes: allChanges,
    legacy_conflicts: rules.detectLegacyConflicts(allSessions),
  };
}
