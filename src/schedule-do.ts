import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_PINNED_NOW,
  MAX_EXAM_PAIR_STUDENTS,
  MAX_TUTOR_SESSIONS_PER_DAY,
  cutoffForDate,
  detectLegacyConflicts,
  formatMinutes,
  getWeekdayName,
  intervalsOverlap,
  isAfterCutoff,
  isMonday,
  isValidDate,
  isValidDuration,
  isValidRoom,
  isWithinOperatingHours,
  normalizeStudentName,
  parseCsv,
  parseTimeToMinutes,
} from "./rules";
import { SCHEMA_STATEMENTS } from "./schema";
import { DEFAULT_LESSONS_CSV, DEFAULT_TUTORS_CSV } from "./seed-data";
import type {
  BookingStatus,
  BookingView,
  CancelLessonInput,
  CreateLessonInput,
  DayScheduleResponse,
  DurationMin,
  MoveLessonInput,
  NoShowInput,
  RoomId,
  RpcErrorStatus,
  RpcResult,
  ScheduleChange,
  SeedSummary,
  SessionView,
  Tutor,
  TutorLoad,
} from "./types";

class RpcFailError extends Error {
  constructor(
    public readonly status: RpcErrorStatus,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

interface SessionRow {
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

interface BookingRow {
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

export class ScheduleDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const ddl of SCHEMA_STATEMENTS) {
        this.ctx.storage.sql.exec(ddl);
      }
      const existing = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM tutors")
        .one();
      if (existing.cnt === 0) {
        this.ctx.storage.transactionSync(() => {
          this.seedInternal(DEFAULT_TUTORS_CSV, DEFAULT_LESSONS_CSV);
        });
      }
    });
  }

  private getNow(nowOverride?: string): string {
    return nowOverride ?? this.env.PINNED_NOW ?? DEFAULT_PINNED_NOW;
  }

  private runTx<T>(fn: () => T): RpcResult<T> {
    try {
      const data = this.ctx.storage.transactionSync(fn);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof RpcFailError) {
        return {
          ok: false,
          status: err.status,
          code: err.code,
          message: err.message,
          details: err.details,
        };
      }
      throw err;
    }
  }

  async seedFromCsv(
    tutorsCsv = DEFAULT_TUTORS_CSV,
    lessonsCsv = DEFAULT_LESSONS_CSV
  ): Promise<RpcResult<SeedSummary>> {
    return this.runTx(() => this.seedInternal(tutorsCsv, lessonsCsv));
  }

  async getSchedule(
    dateParam?: string,
    tutorFilter?: string,
    nowOverride?: string
  ): Promise<RpcResult<DayScheduleResponse>> {
    const now = this.getNow(nowOverride);
    const defaultDate = now.slice(0, 10);
    const date = (dateParam ?? "").trim() || defaultDate;

    if (!isValidDate(date)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_DATE",
        message: `Invalid date "${date}". Expected YYYY-MM-DD.`,
      };
    }

    const tutorId = tutorFilter?.trim() || null;
    if (tutorId) {
      const tutorExists = this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM tutors WHERE tutor_id = ?", tutorId)
        .one();
      if (tutorExists.cnt === 0) {
        return {
          ok: false,
          status: 404,
          code: "TUTOR_NOT_FOUND",
          message: `Tutor "${tutorId}" does not exist.`,
        };
      }
    }

    const allSessions = this.fetchSessionsWithBookings(date);
    const legacyConflicts = detectLegacyConflicts(allSessions);
    const sessions = tutorId
      ? allSessions.filter((s) => s.tutor_id === tutorId)
      : allSessions;

    const tutors = this.fetchTutorLoads(date);
    const changes = this.fetchChanges(date, tutorId);
    const cutoffAt = cutoffForDate(date);

    return {
      ok: true,
      data: {
        date,
        weekday: getWeekdayName(date),
        is_closed_day: isMonday(date),
        now,
        cutoff_at: cutoffAt,
        is_post_cutoff: Date.parse(now) > Date.parse(cutoffAt),
        tutor_filter: tutorId,
        tutors,
        sessions,
        post_cutoff_changes: changes,
        legacy_conflicts: tutorId
          ? legacyConflicts.filter((c) =>
              sessions.some((s) => s.bookings.some((b) => c.lesson_ids.includes(b.lesson_id)))
            )
          : legacyConflicts,
      },
    };
  }

  async createLesson(
    input: CreateLessonInput,
    nowOverride?: string
  ): Promise<RpcResult<{ lesson: BookingView; session: SessionView; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const date = (input.date ?? "").trim();
      const startMin = parseTimeToMinutes(input.start_time ?? "");
      const durationMin = Number(input.duration_min);
      const student = normalizeStudentName(input.student ?? "");
      const tutorId = (input.tutor_id ?? "").trim();
      const room = (input.room ?? "").trim().toUpperCase();
      const isExamPair = Boolean(input.is_exam_pair);
      const note = (input.note ?? "").trim();

      this.validateSlotInputs({ date, startMin, durationMin, student, tutorId, room });

      // 1. Student cannot be in two overlapping active lessons at once
      this.assertNoStudentOverlap(student, date, startMin!, durationMin);

      // 2. Either join an existing matching exam-pair session or allocate a new session
      let sessionId: string;
      if (isExamPair) {
        const existingExam = this.ctx.storage.sql
          .exec<{ session_id: string }>(
            `SELECT session_id FROM sessions
             WHERE date = ? AND start_min = ? AND duration_min = ? AND tutor_id = ? AND room = ?
               AND is_exam_pair = 1 AND is_active = 1
             LIMIT 1`,
            date,
            startMin!,
            durationMin,
            tutorId,
            room
          )
          .toArray()[0];

        if (existingExam) {
          const activeCount = this.ctx.storage.sql
            .exec<{ cnt: number }>(
              "SELECT COUNT(*) AS cnt FROM bookings WHERE session_id = ? AND status != 'cancelled'",
              existingExam.session_id
            )
            .one().cnt;
          if (activeCount >= MAX_EXAM_PAIR_STUDENTS) {
            throw new RpcFailError(
              409,
              "EXAM_PAIR_FULL",
              `Exam pair in ${room} at ${formatMinutes(startMin!)} already has ${MAX_EXAM_PAIR_STUDENTS} students.`
            );
          }
          sessionId = existingExam.session_id;
        } else {
          sessionId = this.createValidatedSession({
            date,
            startMin: startMin!,
            durationMin,
            tutorId,
            room: room as RoomId,
            isExamPair: true,
            excludeSessionId: null,
          });
        }
      } else {
        sessionId = this.createValidatedSession({
          date,
          startMin: startMin!,
          durationMin,
          tutorId,
          room: room as RoomId,
          isExamPair: false,
          excludeSessionId: null,
        });
      }

      const lessonId = this.nextLessonId();
      this.ctx.storage.sql.exec(
        `INSERT INTO bookings (lesson_id, session_id, student, status, cancelled_at, note, created_at, updated_at)
         VALUES (?, ?, ?, 'booked', NULL, ?, ?, ?)`,
        lessonId,
        sessionId,
        student,
        note,
        now,
        now
      );

      let postCutoffLogged = false;
      if (isAfterCutoff(now, date)) {
        postCutoffLogged = true;
        this.insertChange({
          lessonId,
          affectedDate: date,
          tutorId,
          changeType: "added",
          beforeJson: null,
          afterJson: JSON.stringify({
            date,
            start_time: formatMinutes(startMin!),
            duration_min: durationMin,
            tutor_id: tutorId,
            room,
            student,
            is_exam_pair: isExamPair,
          }),
          reason: note || "Booked after 16:00 cut-off",
          changedAt: now,
        });
      }

      const session = this.fetchSessionById(sessionId)!;
      const lesson = session.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session, post_cutoff_logged: postCutoffLogged };
    });
  }

  async moveLesson(
    lessonId: string,
    input: MoveLessonInput,
    nowOverride?: string
  ): Promise<RpcResult<{ lesson: BookingView; session: SessionView; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const existing = this.fetchBookingAndSession(lessonId);
      if (existing.booking.status !== "booked") {
        throw new RpcFailError(
          409,
          "INVALID_STATUS_TRANSITION",
          `Only booked lessons can be moved (current status: ${existing.booking.status}).`
        );
      }

      const oldS = existing.session;
      const date = (input.date ?? oldS.date).trim();
      const startMin = input.start_time
        ? parseTimeToMinutes(input.start_time)
        : oldS.start_min;
      const durationMin =
        input.duration_min !== undefined ? Number(input.duration_min) : oldS.duration_min;
      const tutorId = (input.tutor_id ?? oldS.tutor_id).trim();
      const room = (input.room ?? oldS.room).trim().toUpperCase();
      const isExamPair =
        input.is_exam_pair !== undefined ? Boolean(input.is_exam_pair) : Boolean(oldS.is_exam_pair);
      const note = input.note !== undefined ? input.note.trim() : existing.booking.note;

      this.validateSlotInputs({
        date,
        startMin,
        durationMin,
        student: existing.booking.student,
        tutorId,
        room,
      });

      const slotUnchanged =
        date === oldS.date &&
        startMin === oldS.start_min &&
        durationMin === oldS.duration_min &&
        tutorId === oldS.tutor_id &&
        room === oldS.room &&
        isExamPair === Boolean(oldS.is_exam_pair);

      if (slotUnchanged) {
        if (note !== existing.booking.note) {
          this.ctx.storage.sql.exec(
            "UPDATE bookings SET note = ?, updated_at = ? WHERE lesson_id = ?",
            note,
            now,
            lessonId
          );
        }
        const session = this.fetchSessionById(oldS.session_id)!;
        const lesson = session.bookings.find((b) => b.lesson_id === lessonId)!;
        return { lesson, session, post_cutoff_logged: false };
      }

      this.assertNoStudentOverlap(
        existing.booking.student,
        date,
        startMin!,
        durationMin,
        lessonId
      );

      const activeInOld = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM bookings WHERE session_id = ? AND status != 'cancelled'",
          oldS.session_id
        )
        .one().cnt;
      const oldSessionWillBeEmpty = activeInOld <= 1;
      const excludeSessionId = oldSessionWillBeEmpty ? oldS.session_id : null;

      let newSessionId: string;
      if (isExamPair) {
        const existingExam = this.ctx.storage.sql
          .exec<{ session_id: string }>(
            `SELECT session_id FROM sessions
             WHERE date = ? AND start_min = ? AND duration_min = ? AND tutor_id = ? AND room = ?
               AND is_exam_pair = 1 AND is_active = 1 AND session_id != ?
             LIMIT 1`,
            date,
            startMin!,
            durationMin,
            tutorId,
            room,
            oldS.session_id
          )
          .toArray()[0];

        if (existingExam) {
          const cnt = this.ctx.storage.sql
            .exec<{ cnt: number }>(
              "SELECT COUNT(*) AS cnt FROM bookings WHERE session_id = ? AND status != 'cancelled'",
              existingExam.session_id
            )
            .one().cnt;
          if (cnt >= MAX_EXAM_PAIR_STUDENTS) {
            throw new RpcFailError(
              409,
              "EXAM_PAIR_FULL",
              `Exam pair in ${room} at ${formatMinutes(startMin!)} already has ${MAX_EXAM_PAIR_STUDENTS} students.`
            );
          }
          newSessionId = existingExam.session_id;
        } else {
          newSessionId = this.createValidatedSession({
            date,
            startMin: startMin!,
            durationMin,
            tutorId,
            room: room as RoomId,
            isExamPair: true,
            excludeSessionId,
          });
        }
      } else {
        newSessionId = this.createValidatedSession({
          date,
          startMin: startMin!,
          durationMin,
          tutorId,
          room: room as RoomId,
          isExamPair: false,
          excludeSessionId,
        });
      }

      this.ctx.storage.sql.exec(
        `UPDATE bookings SET session_id = ?, note = ?, updated_at = ? WHERE lesson_id = ?`,
        newSessionId,
        note,
        now,
        lessonId
      );

      if (oldSessionWillBeEmpty) {
        this.ctx.storage.sql.exec(
          "UPDATE sessions SET is_active = 0 WHERE session_id = ?",
          oldS.session_id
        );
      }

      const beforeJson = JSON.stringify({
        date: oldS.date,
        start_time: formatMinutes(oldS.start_min),
        duration_min: oldS.duration_min,
        tutor_id: oldS.tutor_id,
        room: oldS.room,
        student: existing.booking.student,
      });
      const afterJson = JSON.stringify({
        date,
        start_time: formatMinutes(startMin!),
        duration_min: durationMin,
        tutor_id: tutorId,
        room,
        student: existing.booking.student,
      });

      let postCutoffLogged = false;
      if (isAfterCutoff(now, oldS.date)) {
        postCutoffLogged = true;
        this.insertChange({
          lessonId,
          affectedDate: oldS.date,
          tutorId: oldS.tutor_id,
          changeType: "moved",
          beforeJson,
          afterJson,
          reason: note || "Moved after 16:00 cut-off",
          changedAt: now,
        });
      }
      if (
        (date !== oldS.date || tutorId !== oldS.tutor_id) &&
        isAfterCutoff(now, date)
      ) {
        postCutoffLogged = true;
        this.insertChange({
          lessonId,
          affectedDate: date,
          tutorId,
          changeType: "moved",
          beforeJson,
          afterJson,
          reason: note || "Moved in after 16:00 cut-off",
          changedAt: now,
        });
      }

      const session = this.fetchSessionById(newSessionId)!;
      const lesson = session.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session, post_cutoff_logged: postCutoffLogged };
    });
  }

  async cancelLesson(
    lessonId: string,
    input: CancelLessonInput = {},
    nowOverride?: string
  ): Promise<RpcResult<{ lesson: BookingView; session_freed: boolean; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const existing = this.fetchBookingAndSession(lessonId);
      if (existing.booking.status !== "booked") {
        throw new RpcFailError(
          409,
          "INVALID_STATUS_TRANSITION",
          `Cannot cancel lesson in status "${existing.booking.status}".`
        );
      }

      const reason = (input.reason ?? "").trim();
      const nextNote = reason
        ? existing.booking.note
          ? `${existing.booking.note}; ${reason}`
          : reason
        : existing.booking.note;

      this.ctx.storage.sql.exec(
        `UPDATE bookings
         SET status = 'cancelled', cancelled_at = ?, note = ?, updated_at = ?
         WHERE lesson_id = ?`,
        now,
        nextNote,
        now,
        lessonId
      );

      const remaining = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM bookings WHERE session_id = ? AND status != 'cancelled'",
          existing.session.session_id
        )
        .one().cnt;

      const sessionFreed = remaining === 0;
      if (sessionFreed) {
        this.ctx.storage.sql.exec(
          "UPDATE sessions SET is_active = 0 WHERE session_id = ?",
          existing.session.session_id
        );
      }

      let postCutoffLogged = false;
      if (isAfterCutoff(now, existing.session.date)) {
        postCutoffLogged = true;
        this.insertChange({
          lessonId,
          affectedDate: existing.session.date,
          tutorId: existing.session.tutor_id,
          changeType: "cancelled",
          beforeJson: JSON.stringify({
            date: existing.session.date,
            start_time: formatMinutes(existing.session.start_min),
            duration_min: existing.session.duration_min,
            tutor_id: existing.session.tutor_id,
            room: existing.session.room,
            student: existing.booking.student,
            status: "booked",
          }),
          afterJson: JSON.stringify({
            status: "cancelled",
            cancelled_at: now,
            session_freed: sessionFreed,
          }),
          reason: reason || "Cancelled after 16:00 cut-off",
          changedAt: now,
        });
      }

      const updated = this.fetchSessionById(existing.session.session_id)!;
      const lesson = updated.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session_freed: sessionFreed, post_cutoff_logged: postCutoffLogged };
    });
  }

  async markNoShow(
    lessonId: string,
    input: NoShowInput = {},
    nowOverride?: string
  ): Promise<RpcResult<{ lesson: BookingView; session_freed: false; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const existing = this.fetchBookingAndSession(lessonId);
      if (existing.booking.status !== "booked") {
        throw new RpcFailError(
          409,
          "INVALID_STATUS_TRANSITION",
          `Cannot mark no_show from status "${existing.booking.status}".`
        );
      }

      const reason = (input.note ?? "").trim();
      const nextNote = reason
        ? existing.booking.note
          ? `${existing.booking.note}; ${reason}`
          : reason
        : existing.booking.note;

      // No-show keeps sessions.is_active = 1 (frees neither room nor tutor slot)
      this.ctx.storage.sql.exec(
        `UPDATE bookings SET status = 'no_show', note = ?, updated_at = ? WHERE lesson_id = ?`,
        nextNote,
        now,
        lessonId
      );

      let postCutoffLogged = false;
      if (isAfterCutoff(now, existing.session.date)) {
        postCutoffLogged = true;
        this.insertChange({
          lessonId,
          affectedDate: existing.session.date,
          tutorId: existing.session.tutor_id,
          changeType: "no_show",
          beforeJson: JSON.stringify({ status: "booked", student: existing.booking.student }),
          afterJson: JSON.stringify({ status: "no_show", session_freed: false }),
          reason: reason || "Marked no-show",
          changedAt: now,
        });
      }

      const updated = this.fetchSessionById(existing.session.session_id)!;
      const lesson = updated.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session_freed: false, post_cutoff_logged: postCutoffLogged };
    });
  }

  private seedInternal(tutorsCsv: string, lessonsCsv: string): SeedSummary {
    this.ctx.storage.sql.exec("DELETE FROM schedule_changes");
    this.ctx.storage.sql.exec("DELETE FROM bookings");
    this.ctx.storage.sql.exec("DELETE FROM sessions");
    this.ctx.storage.sql.exec("DELETE FROM tutors");

    const tutorRows = parseCsv(tutorsCsv);
    for (const t of tutorRows) {
      this.ctx.storage.sql.exec(
        "INSERT INTO tutors (tutor_id, tutor_name, subject, phone) VALUES (?, ?, ?, ?)",
        t.tutor_id,
        t.tutor_name,
        t.subject,
        t.phone
      );
    }

    const lessonRows = parseCsv(lessonsCsv);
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
      const startMin = parseTimeToMinutes(first.start_time);
      if (startMin === null) {
        throw new RpcFailError(400, "INVALID_SEED_TIME", `Bad seed time on ${first.lesson_id}`);
      }
      const durationMin = Number(first.duration_min);
      const isExamPair =
        rows.length > 1 || first.note.toLowerCase().includes("exam pair") ? 1 : 0;
      const isActive = rows.some((r) => r.status !== "cancelled") ? 1 : 0;

      this.ctx.storage.sql.exec(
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
        const status = r.status as BookingStatus;
        const cancelledAt = status === "cancelled" ? r.cancelled_at : null;
        const createdAt = `${r.date}T00:00:00+07:00`;
        const updatedAt = cancelledAt ?? createdAt;

        this.ctx.storage.sql.exec(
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

        if (status === "cancelled" && cancelledAt && isAfterCutoff(cancelledAt, r.date)) {
          this.insertChange({
            lessonId: r.lesson_id,
            affectedDate: r.date,
            tutorId: r.tutor_id,
            changeType: "cancelled",
            beforeJson: JSON.stringify({
              date: r.date,
              start_time: r.start_time,
              duration_min: Number(r.duration_min),
              tutor_id: r.tutor_id,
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

    const allSessions = this.fetchSessionsWithBookings();
    const allChanges = this.fetchChanges();
    return {
      tutors_loaded: tutorRows.length,
      sessions_loaded: sessionsLoaded,
      bookings_loaded: bookingsLoaded,
      post_cutoff_changes: allChanges,
      legacy_conflicts: detectLegacyConflicts(allSessions),
    };
  }

  private validateSlotInputs(params: {
    date: string;
    startMin: number | null;
    durationMin: number;
    student: string;
    tutorId: string;
    room: string;
  }): void {
    const { date, startMin, durationMin, student, tutorId, room } = params;
    if (!isValidDate(date)) {
      throw new RpcFailError(400, "INVALID_DATE", `Invalid date "${date}". Expected YYYY-MM-DD.`);
    }
    if (isMonday(date)) {
      throw new RpcFailError(
        400,
        "CLOSED_ON_MONDAY",
        `Bright Path is closed on Mondays (${date}) for room cleaning.`
      );
    }
    if (startMin === null) {
      throw new RpcFailError(400, "INVALID_TIME", "Invalid start_time. Expected HH:MM (24-hour).");
    }
    if (!isValidDuration(durationMin)) {
      throw new RpcFailError(400, "INVALID_DURATION", "Lessons must be 60 or 90 minutes.");
    }
    if (!isWithinOperatingHours(startMin, durationMin)) {
      throw new RpcFailError(
        400,
        "OUTSIDE_OPERATING_HOURS",
        "Lessons must fit within operating hours (08:00–22:00)."
      );
    }
    if (!isValidRoom(room)) {
      throw new RpcFailError(400, "INVALID_ROOM", `Room "${room}" must be one of R1–R6.`);
    }
    if (!student) {
      throw new RpcFailError(400, "INVALID_STUDENT", "Student name is required.");
    }
    const tutor = this.ctx.storage.sql
      .exec<{ tutor_id: string }>("SELECT tutor_id FROM tutors WHERE tutor_id = ?", tutorId)
      .toArray()[0];
    if (!tutor) {
      throw new RpcFailError(404, "TUTOR_NOT_FOUND", `Tutor "${tutorId}" does not exist.`);
    }
  }

  private assertNoStudentOverlap(
    student: string,
    date: string,
    startMin: number,
    durationMin: number,
    excludeLessonId?: string
  ): void {
    const rows = this.ctx.storage.sql
      .exec<{
        lesson_id: string;
        start_min: number;
        duration_min: number;
        tutor_id: string;
        room: string;
      }>(
        `SELECT b.lesson_id, s.start_min, s.duration_min, s.tutor_id, s.room
         FROM bookings b
         JOIN sessions s ON s.session_id = b.session_id
         WHERE lower(trim(b.student)) = lower(trim(?))
           AND s.date = ?
           AND b.status != 'cancelled'
           AND (? IS NULL OR b.lesson_id != ?)`,
        student,
        date,
        excludeLessonId ?? null,
        excludeLessonId ?? null
      )
      .toArray();

    for (const r of rows) {
      if (intervalsOverlap(startMin, durationMin, r.start_min, r.duration_min)) {
        throw new RpcFailError(
          409,
          "STUDENT_CONFLICT",
          `Student "${student}" is already booked on ${date} at ${formatMinutes(r.start_min)}–${formatMinutes(r.start_min + r.duration_min)} (${r.tutor_id}, ${r.room}).`
        );
      }
    }
  }

  private createValidatedSession(params: {
    date: string;
    startMin: number;
    durationMin: number;
    tutorId: string;
    room: RoomId;
    isExamPair: boolean;
    excludeSessionId: string | null;
  }): string {
    const { date, startMin, durationMin, tutorId, room, isExamPair, excludeSessionId } = params;

    const daySessions = this.ctx.storage.sql
      .exec<{
        session_id: string;
        start_min: number;
        duration_min: number;
        tutor_id: string;
        room: string;
        is_exam_pair: number;
      }>(
        `SELECT session_id, start_min, duration_min, tutor_id, room, is_exam_pair
         FROM sessions
         WHERE date = ? AND is_active = 1 AND (? IS NULL OR session_id != ?)`,
        date,
        excludeSessionId,
        excludeSessionId
      )
      .toArray();

    for (const s of daySessions) {
      if (!intervalsOverlap(startMin, durationMin, s.start_min, s.duration_min)) continue;

      if (s.room === room) {
        if (
          s.is_exam_pair === 1 &&
          !isExamPair &&
          s.tutor_id === tutorId &&
          s.start_min === startMin &&
          s.duration_min === durationMin
        ) {
          throw new RpcFailError(
            409,
            "ROOM_CONFLICT",
            `Room ${room} at ${formatMinutes(startMin)} holds an exam pair; pass is_exam_pair=true to add a second student.`
          );
        }
        throw new RpcFailError(
          409,
          "ROOM_CONFLICT",
          `Room ${room} is already occupied on ${date} (${formatMinutes(s.start_min)}–${formatMinutes(s.start_min + s.duration_min)}).`
        );
      }

      if (s.tutor_id === tutorId) {
        throw new RpcFailError(
          409,
          "TUTOR_CONFLICT",
          `Tutor ${tutorId} is already teaching on ${date} (${formatMinutes(s.start_min)}–${formatMinutes(s.start_min + s.duration_min)} in ${s.room}).`
        );
      }
    }

    const tutorSessionCount = daySessions.filter((s) => s.tutor_id === tutorId).length;
    if (tutorSessionCount >= MAX_TUTOR_SESSIONS_PER_DAY) {
      throw new RpcFailError(
        409,
        "TUTOR_DAILY_LIMIT_EXCEEDED",
        `Tutor ${tutorId} already has ${tutorSessionCount}/${MAX_TUTOR_SESSIONS_PER_DAY} active sessions on ${date}.`
      );
    }

    const sessionId = `S-${crypto.randomUUID().slice(0, 8)}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (session_id, date, start_min, duration_min, tutor_id, room, is_exam_pair, is_active, is_legacy_seed)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)`,
      sessionId,
      date,
      startMin,
      durationMin,
      tutorId,
      room,
      isExamPair ? 1 : 0
    );
    return sessionId;
  }

  private nextLessonId(): string {
    const rows = this.ctx.storage.sql
      .exec<{ lesson_id: string }>("SELECT lesson_id FROM bookings WHERE lesson_id GLOB 'L[0-9]*'")
      .toArray();
    let maxNum = 0;
    for (const r of rows) {
      const n = Number(r.lesson_id.slice(1));
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
    return `L${String(maxNum + 1).padStart(3, "0")}`;
  }

  private insertChange(params: {
    lessonId: string;
    affectedDate: string;
    tutorId: string;
    changeType: "added" | "moved" | "cancelled" | "no_show";
    beforeJson: string | null;
    afterJson: string | null;
    reason: string;
    changedAt: string;
  }): void {
    this.ctx.storage.sql.exec(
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

  private fetchBookingAndSession(lessonId: string): {
    booking: BookingRow;
    session: SessionRow;
  } {
    const booking = this.ctx.storage.sql
      .exec<BookingRow>("SELECT * FROM bookings WHERE lesson_id = ?", lessonId)
      .toArray()[0];
    if (!booking) {
      throw new RpcFailError(404, "LESSON_NOT_FOUND", `Lesson "${lessonId}" not found.`);
    }
    const session = this.ctx.storage.sql
      .exec<SessionRow>(
        `SELECT s.*, t.tutor_name
         FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
         WHERE s.session_id = ?`,
        booking.session_id
      )
      .one();
    return { booking, session };
  }

  private fetchSessionById(sessionId: string): SessionView | null {
    const row = this.ctx.storage.sql
      .exec<SessionRow>(
        `SELECT s.*, t.tutor_name
         FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
         WHERE s.session_id = ?`,
        sessionId
      )
      .toArray()[0];
    if (!row) return null;
    const bookings = this.ctx.storage.sql
      .exec<BookingRow>(
        "SELECT * FROM bookings WHERE session_id = ? ORDER BY lesson_id",
        sessionId
      )
      .toArray()
      .map(this.mapBooking);
    return this.mapSession(row, bookings);
  }

  private fetchSessionsWithBookings(date?: string): SessionView[] {
    const sessionRows = date
      ? this.ctx.storage.sql
          .exec<SessionRow>(
            `SELECT s.*, t.tutor_name
             FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
             WHERE s.date = ?
             ORDER BY s.start_min, s.room, s.session_id`,
            date
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<SessionRow>(
            `SELECT s.*, t.tutor_name
             FROM sessions s JOIN tutors t ON t.tutor_id = s.tutor_id
             ORDER BY s.date, s.start_min, s.room, s.session_id`
          )
          .toArray();

    const bookingRows = date
      ? this.ctx.storage.sql
          .exec<BookingRow>(
            `SELECT b.*
             FROM bookings b JOIN sessions s ON s.session_id = b.session_id
             WHERE s.date = ?
             ORDER BY b.lesson_id`,
            date
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<BookingRow>("SELECT * FROM bookings ORDER BY lesson_id")
          .toArray();

    const bySession = new Map<string, BookingView[]>();
    for (const b of bookingRows) {
      const list = bySession.get(b.session_id) ?? [];
      list.push(this.mapBooking(b));
      bySession.set(b.session_id, list);
    }

    return sessionRows.map((s) => this.mapSession(s, bySession.get(s.session_id) ?? []));
  }

  private fetchTutorLoads(date: string): TutorLoad[] {
    const tutors = this.ctx.storage.sql
      .exec<Tutor & { [key: string]: SqlStorageValue }>(
        "SELECT tutor_id, tutor_name, subject, phone FROM tutors ORDER BY tutor_id"
      )
      .toArray();
    const counts = this.ctx.storage.sql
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
        max_sessions: MAX_TUTOR_SESSIONS_PER_DAY,
        over_limit: active > MAX_TUTOR_SESSIONS_PER_DAY,
      };
    });
  }

  private fetchChanges(date?: string, tutorId?: string | null): ScheduleChange[] {
    let sql = `SELECT c.*, t.tutor_name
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
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }
    sql += " ORDER BY c.change_id DESC";

    return this.ctx.storage.sql
      .exec<ChangeRow>(sql, ...args)
      .toArray()
      .map((c) => ({
        change_id: c.change_id,
        lesson_id: c.lesson_id,
        affected_date: c.affected_date,
        tutor_id: c.tutor_id,
        tutor_name: c.tutor_name,
        change_type: c.change_type as ScheduleChange["change_type"],
        before_json: c.before_json,
        after_json: c.after_json,
        reason: c.reason,
        changed_at: c.changed_at,
      }));
  }

  private mapSession(row: SessionRow, bookings: BookingView[]): SessionView {
    return {
      session_id: row.session_id,
      date: row.date,
      start_time: formatMinutes(row.start_min),
      end_time: formatMinutes(row.start_min + row.duration_min),
      start_min: row.start_min,
      duration_min: row.duration_min as DurationMin,
      tutor_id: row.tutor_id,
      tutor_name: row.tutor_name,
      room: row.room as RoomId,
      is_exam_pair: row.is_exam_pair === 1,
      is_active: row.is_active === 1,
      is_legacy_seed: row.is_legacy_seed === 1,
      bookings,
    };
  }

  private mapBooking = (row: BookingRow): BookingView => ({
    lesson_id: row.lesson_id,
    session_id: row.session_id,
    student: row.student,
    status: row.status as BookingStatus,
    cancelled_at: row.cancelled_at,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}
