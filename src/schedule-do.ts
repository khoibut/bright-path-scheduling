import { DurableObject } from "cloudflare:workers";
import * as queries from "./queries";
import * as rules from "./rules";
import { SCHEMA_STATEMENTS } from "./schema";
import { DEFAULT_LESSONS_CSV, DEFAULT_TUTORS_CSV } from "./seed-data";
import type * as T from "./types";

class RpcFailError extends Error {
  constructor(
    public readonly status: T.RpcErrorStatus,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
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
    return nowOverride ?? this.env.PINNED_NOW ?? rules.DEFAULT_PINNED_NOW;
  }

  private runTx<R>(fn: () => R): T.RpcResult<R> {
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
  ): Promise<T.RpcResult<T.SeedSummary>> {
    return this.runTx(() => this.seedInternal(tutorsCsv, lessonsCsv));
  }

  async getSchedule(
    dateParam?: string,
    tutorFilter?: string,
    nowOverride?: string
  ): Promise<T.RpcResult<T.DayScheduleResponse>> {
    const now = this.getNow(nowOverride);
    const defaultDate = now.slice(0, 10);
    const date = (dateParam ?? "").trim() || defaultDate;

    if (!rules.isValidDate(date)) {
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

    const allSessions = queries.fetchSessionsWithBookings(this.ctx.storage.sql, date);
    const legacyConflicts = rules.detectLegacyConflicts(allSessions);
    const sessions = tutorId
      ? allSessions.filter((s) => s.tutor_id === tutorId)
      : allSessions;

    const tutors = queries.fetchTutorLoads(this.ctx.storage.sql, date);
    const changes = queries.fetchChanges(this.ctx.storage.sql, date, tutorId);
    const cutoffAt = rules.cutoffForDate(date);

    return {
      ok: true,
      data: {
        date,
        weekday: rules.getWeekdayName(date),
        is_closed_day: rules.isMonday(date),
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
    input: T.CreateLessonInput,
    nowOverride?: string
  ): Promise<T.RpcResult<{ lesson: T.BookingView; session: T.SessionView; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const date = (input.date ?? "").trim();
      const startMin = rules.parseTimeToMinutes(input.start_time ?? "");
      const durationMin = Number(input.duration_min);
      const student = rules.normalizeStudentName(input.student ?? "");
      const tutorId = (input.tutor_id ?? "").trim();
      const room = (input.room ?? "").trim().toUpperCase();
      const isExamPair = Boolean(input.is_exam_pair);
      const note = (input.note ?? "").trim();

      this.validateSlotInputs({ date, startMin, durationMin, student, tutorId, room });

      // 1. Student cannot be in two overlapping active lessons at once
      this.assertNoStudentOverlap(student, date, startMin!, durationMin);

      // 2. Either join an existing matching exam-pair session or allocate a new session
      const sessionId = this.allocateSession({
        date,
        startMin: startMin!,
        durationMin,
        tutorId,
        room: room as T.RoomId,
        isExamPair,
        excludeSessionId: null,
      });

      const lessonId = queries.nextLessonId(this.ctx.storage.sql);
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
      if (rules.isAfterCutoff(now, date)) {
        postCutoffLogged = true;
        queries.insertChange(this.ctx.storage.sql, {
          lessonId,
          affectedDate: date,
          tutorId,
          changeType: "added",
          beforeJson: null,
          afterJson: queries.slotSnapshot({
            date,
            startTime: rules.formatMinutes(startMin!),
            durationMin,
            tutorId,
            room,
            student,
            isExamPair,
          }),
          reason: note || "Booked after 16:00 cut-off",
          changedAt: now,
        });
      }

      const session = queries.fetchSessionById(this.ctx.storage.sql, sessionId)!;
      const lesson = session.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session, post_cutoff_logged: postCutoffLogged };
    });
  }

  async moveLesson(
    lessonId: string,
    input: T.MoveLessonInput,
    nowOverride?: string
  ): Promise<T.RpcResult<{ lesson: T.BookingView; session: T.SessionView; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const existing = queries.fetchBookingAndSession(this.ctx.storage.sql, lessonId);
      if (!existing) {
        throw new RpcFailError(404, "LESSON_NOT_FOUND", `Lesson "${lessonId}" not found.`);
      }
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
        ? rules.parseTimeToMinutes(input.start_time)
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
        const session = queries.fetchSessionById(this.ctx.storage.sql, oldS.session_id)!;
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

      const activeInOld = queries.countActiveBookings(this.ctx.storage.sql, oldS.session_id);
      const oldSessionWillBeEmpty = activeInOld <= 1;
      const excludeSessionId = oldSessionWillBeEmpty ? oldS.session_id : null;

      const newSessionId = this.allocateSession({
        date,
        startMin: startMin!,
        durationMin,
        tutorId,
        room: room as T.RoomId,
        isExamPair,
        excludeSessionId,
        excludeExamMatchSessionId: oldS.session_id,
      });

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

      const beforeJson = queries.slotSnapshot({
        date: oldS.date,
        startTime: rules.formatMinutes(oldS.start_min),
        durationMin: oldS.duration_min,
        tutorId: oldS.tutor_id,
        room: oldS.room,
        student: existing.booking.student,
      });
      const afterJson = queries.slotSnapshot({
        date,
        startTime: rules.formatMinutes(startMin!),
        durationMin,
        tutorId,
        room,
        student: existing.booking.student,
      });

      let postCutoffLogged = false;
      if (rules.isAfterCutoff(now, oldS.date)) {
        postCutoffLogged = true;
        queries.insertChange(this.ctx.storage.sql, {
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
        rules.isAfterCutoff(now, date)
      ) {
        postCutoffLogged = true;
        queries.insertChange(this.ctx.storage.sql, {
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

      const session = queries.fetchSessionById(this.ctx.storage.sql, newSessionId)!;
      const lesson = session.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session, post_cutoff_logged: postCutoffLogged };
    });
  }

  async cancelLesson(
    lessonId: string,
    input: T.CancelLessonInput = {},
    nowOverride?: string
  ): Promise<T.RpcResult<{ lesson: T.BookingView; session_freed: boolean; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const existing = queries.fetchBookingAndSession(this.ctx.storage.sql, lessonId);
      if (!existing) {
        throw new RpcFailError(404, "LESSON_NOT_FOUND", `Lesson "${lessonId}" not found.`);
      }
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

      const remaining = queries.countActiveBookings(
        this.ctx.storage.sql,
        existing.session.session_id
      );

      const sessionFreed = remaining === 0;
      if (sessionFreed) {
        this.ctx.storage.sql.exec(
          "UPDATE sessions SET is_active = 0 WHERE session_id = ?",
          existing.session.session_id
        );
      }

      let postCutoffLogged = false;
      if (rules.isAfterCutoff(now, existing.session.date)) {
        postCutoffLogged = true;
        queries.insertChange(this.ctx.storage.sql, {
          lessonId,
          affectedDate: existing.session.date,
          tutorId: existing.session.tutor_id,
          changeType: "cancelled",
          beforeJson: queries.slotSnapshot({
            date: existing.session.date,
            startTime: rules.formatMinutes(existing.session.start_min),
            durationMin: existing.session.duration_min,
            tutorId: existing.session.tutor_id,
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

      const updated = queries.fetchSessionById(this.ctx.storage.sql, existing.session.session_id)!;
      const lesson = updated.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session_freed: sessionFreed, post_cutoff_logged: postCutoffLogged };
    });
  }

  async markNoShow(
    lessonId: string,
    input: T.NoShowInput = {},
    nowOverride?: string
  ): Promise<T.RpcResult<{ lesson: T.BookingView; session_freed: false; post_cutoff_logged: boolean }>> {
    const now = this.getNow(nowOverride);
    return this.runTx(() => {
      const existing = queries.fetchBookingAndSession(this.ctx.storage.sql, lessonId);
      if (!existing) {
        throw new RpcFailError(404, "LESSON_NOT_FOUND", `Lesson "${lessonId}" not found.`);
      }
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
      if (rules.isAfterCutoff(now, existing.session.date)) {
        postCutoffLogged = true;
        queries.insertChange(this.ctx.storage.sql, {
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

      const updated = queries.fetchSessionById(this.ctx.storage.sql, existing.session.session_id)!;
      const lesson = updated.bookings.find((b) => b.lesson_id === lessonId)!;
      return { lesson, session_freed: false, post_cutoff_logged: postCutoffLogged };
    });
  }

  private seedInternal(tutorsCsv: string, lessonsCsv: string): T.SeedSummary {
    this.ctx.storage.sql.exec("DELETE FROM schedule_changes");
    this.ctx.storage.sql.exec("DELETE FROM bookings");
    this.ctx.storage.sql.exec("DELETE FROM sessions");
    this.ctx.storage.sql.exec("DELETE FROM tutors");

    const tutorRows = rules.parseCsv(tutorsCsv);
    for (const t of tutorRows) {
      this.ctx.storage.sql.exec(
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
        const status = r.status as T.BookingStatus;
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

        if (status === "cancelled" && cancelledAt && rules.isAfterCutoff(cancelledAt, r.date)) {
          queries.insertChange(this.ctx.storage.sql, {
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

    const allSessions = queries.fetchSessionsWithBookings(this.ctx.storage.sql);
    const allChanges = queries.fetchChanges(this.ctx.storage.sql);
    return {
      tutors_loaded: tutorRows.length,
      sessions_loaded: sessionsLoaded,
      bookings_loaded: bookingsLoaded,
      post_cutoff_changes: allChanges,
      legacy_conflicts: rules.detectLegacyConflicts(allSessions),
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
    if (!rules.isValidDate(date)) {
      throw new RpcFailError(400, "INVALID_DATE", `Invalid date "${date}". Expected YYYY-MM-DD.`);
    }
    if (rules.isMonday(date)) {
      throw new RpcFailError(
        400,
        "CLOSED_ON_MONDAY",
        `Bright Path is closed on Mondays (${date}) for room cleaning.`
      );
    }
    if (startMin === null) {
      throw new RpcFailError(400, "INVALID_TIME", "Invalid start_time. Expected HH:MM (24-hour).");
    }
    if (!rules.isValidDuration(durationMin)) {
      throw new RpcFailError(400, "INVALID_DURATION", "Lessons must be 60 or 90 minutes.");
    }
    if (!rules.isWithinOperatingHours(startMin, durationMin)) {
      throw new RpcFailError(
        400,
        "OUTSIDE_OPERATING_HOURS",
        "Lessons must fit within operating hours (08:00–22:00)."
      );
    }
    if (!rules.isValidRoom(room)) {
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
      if (rules.intervalsOverlap(startMin, durationMin, r.start_min, r.duration_min)) {
        throw new RpcFailError(
          409,
          "STUDENT_CONFLICT",
          `Student "${student}" is already booked on ${date} at ${rules.formatMinutes(r.start_min)}–${rules.formatMinutes(r.start_min + r.duration_min)} (${r.tutor_id}, ${r.room}).`
        );
      }
    }
  }

  private allocateSession(params: {
    date: string;
    startMin: number;
    durationMin: number;
    tutorId: string;
    room: T.RoomId;
    isExamPair: boolean;
    excludeSessionId: string | null;
    excludeExamMatchSessionId?: string | null;
  }): string {
    const {
      date,
      startMin,
      durationMin,
      tutorId,
      room,
      isExamPair,
      excludeSessionId,
      excludeExamMatchSessionId = null,
    } = params;

    if (isExamPair) {
      const existingExam = this.ctx.storage.sql
        .exec<{ session_id: string }>(
          `SELECT session_id FROM sessions
           WHERE date = ? AND start_min = ? AND duration_min = ? AND tutor_id = ? AND room = ?
             AND is_exam_pair = 1 AND is_active = 1
             AND (? IS NULL OR session_id != ?)
           LIMIT 1`,
          date,
          startMin,
          durationMin,
          tutorId,
          room,
          excludeExamMatchSessionId,
          excludeExamMatchSessionId
        )
        .toArray()[0];

      if (existingExam) {
        const activeCount = queries.countActiveBookings(
          this.ctx.storage.sql,
          existingExam.session_id
        );
        if (activeCount >= rules.MAX_EXAM_PAIR_STUDENTS) {
          throw new RpcFailError(
            409,
            "EXAM_PAIR_FULL",
            `Exam pair in ${room} at ${rules.formatMinutes(startMin)} already has ${rules.MAX_EXAM_PAIR_STUDENTS} students.`
          );
        }
        return existingExam.session_id;
      }
    }

    return this.createValidatedSession({
      date,
      startMin,
      durationMin,
      tutorId,
      room,
      isExamPair,
      excludeSessionId,
    });
  }

  private createValidatedSession(params: {
    date: string;
    startMin: number;
    durationMin: number;
    tutorId: string;
    room: T.RoomId;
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
      if (!rules.intervalsOverlap(startMin, durationMin, s.start_min, s.duration_min)) continue;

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
            `Room ${room} at ${rules.formatMinutes(startMin)} holds an exam pair; pass is_exam_pair=true to add a second student.`
          );
        }
        throw new RpcFailError(
          409,
          "ROOM_CONFLICT",
          `Room ${room} is already occupied on ${date} (${rules.formatMinutes(s.start_min)}–${rules.formatMinutes(s.start_min + s.duration_min)}).`
        );
      }

      if (s.tutor_id === tutorId) {
        throw new RpcFailError(
          409,
          "TUTOR_CONFLICT",
          `Tutor ${tutorId} is already teaching on ${date} (${rules.formatMinutes(s.start_min)}–${rules.formatMinutes(s.start_min + s.duration_min)} in ${s.room}).`
        );
      }
    }

    const tutorSessionCount = daySessions.filter((s) => s.tutor_id === tutorId).length;
    if (tutorSessionCount >= rules.MAX_TUTOR_SESSIONS_PER_DAY) {
      throw new RpcFailError(
        409,
        "TUTOR_DAILY_LIMIT_EXCEEDED",
        `Tutor ${tutorId} already has ${tutorSessionCount}/${rules.MAX_TUTOR_SESSIONS_PER_DAY} active sessions on ${date}.`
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
}
