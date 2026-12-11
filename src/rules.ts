import type { DurationMin, LegacyConflict, RoomId, SessionView } from "./types";

export const DEFAULT_PINNED_NOW = "2026-03-05T17:00:00+07:00";
export const VALID_ROOMS: readonly RoomId[] = ["R1", "R2", "R3", "R4", "R5", "R6"];
export const VALID_DURATIONS: readonly DurationMin[] = [60, 90];
export const OPEN_MIN = 8 * 60; // 08:00
export const CLOSE_MIN = 22 * 60; // 22:00
export const MAX_TUTOR_SESSIONS_PER_DAY = 6;
export const MAX_EXAM_PAIR_STUDENTS = 2;

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function getWeekdayName(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return WEEKDAYS[dt.getUTCDay()];
}

export function isMonday(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1;
}

export function parseTimeToMinutes(hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatMinutes(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function isValidRoom(room: string): room is RoomId {
  return (VALID_ROOMS as readonly string[]).includes(room);
}

export function isValidDuration(dur: number): dur is DurationMin {
  return (VALID_DURATIONS as readonly number[]).includes(dur);
}

export function isWithinOperatingHours(startMin: number, durationMin: number): boolean {
  return startMin >= OPEN_MIN && startMin + durationMin <= CLOSE_MIN;
}

/** Half-open [start, end) interval overlap check. Back-to-back lessons do not overlap. */
export function intervalsOverlap(
  startA: number,
  durA: number,
  startB: number,
  durB: number
): boolean {
  return startA < startB + durB && startB < startA + durA;
}

/** Tomorrow's schedule is final at 16:00 today (+07:00). */
export function cutoffForDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  const py = prev.getUTCFullYear();
  const pm = String(prev.getUTCMonth() + 1).padStart(2, "0");
  const pd = String(prev.getUTCDate()).padStart(2, "0");
  return `${py}-${pm}-${pd}T16:00:00+07:00`;
}

export function isAfterCutoff(timestampIso: string, lessonDate: string): boolean {
  return Date.parse(timestampIso) > Date.parse(cutoffForDate(lessonDate));
}

export function normalizeStudentName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

/** Minimal RFC-4180 CSV parser returning trimmed header-keyed objects. */
export function parseCsv(text: string): Record<string, string>[] {
  const lines: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (current.length > 0) lines.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.length > 0) lines.push(current);
  if (lines.length === 0) return [];

  const splitRow = (line: string): string[] => {
    const cols: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = !quoted;
        }
      } else if (ch === "," && !quoted) {
        cols.push(cell);
        cell = "";
      } else {
        cell += ch;
      }
    }
    cols.push(cell);
    return cols;
  };

  const headers = splitRow(lines[0]).map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const values = splitRow(line);
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      row[h] = (values[idx] ?? "").trim();
    });
    return row;
  });
}

/**
 * Scans sessions (typically from the legacy seed export) for rule violations
 * so pre-existing bad data is surfaced visibly rather than silently dropped.
 */
export function detectLegacyConflicts(sessions: SessionView[]): LegacyConflict[] {
  const conflicts: LegacyConflict[] = [];
  const activeSessions = sessions.filter((s) => s.is_active);

  // 1. Closed Mondays
  for (const s of activeSessions) {
    if (isMonday(s.date)) {
      conflicts.push({
        code: "CLOSED_MONDAY",
        date: s.date,
        message: `Booked on closed Monday (${s.date} ${s.start_time}, ${s.tutor_id} in ${s.room})`,
        lesson_ids: s.bookings.filter((b) => b.status !== "cancelled").map((b) => b.lesson_id),
      });
    }
  }

  // 2. Tutor daily limit (> 6 active sessions/day)
  const byTutorDay = new Map<string, SessionView[]>();
  for (const s of activeSessions) {
    const key = `${s.tutor_id}|${s.date}`;
    const arr = byTutorDay.get(key) ?? [];
    arr.push(s);
    byTutorDay.set(key, arr);
  }
  for (const [, list] of byTutorDay) {
    if (list.length > MAX_TUTOR_SESSIONS_PER_DAY) {
      const first = list[0];
      conflicts.push({
        code: "TUTOR_DAILY_LIMIT_EXCEEDED",
        date: first.date,
        message: `Tutor ${first.tutor_name} (${first.tutor_id}) has ${list.length} active sessions on ${first.date} (max ${MAX_TUTOR_SESSIONS_PER_DAY})`,
        lesson_ids: list.flatMap((s) =>
          s.bookings.filter((b) => b.status !== "cancelled").map((b) => b.lesson_id)
        ),
      });
    }
  }

  // 3. Tutor & room overlaps across distinct active sessions
  for (let i = 0; i < activeSessions.length; i++) {
    for (let j = i + 1; j < activeSessions.length; j++) {
      const a = activeSessions[i];
      const b = activeSessions[j];
      if (a.date !== b.date) continue;
      if (!intervalsOverlap(a.start_min, a.duration_min, b.start_min, b.duration_min)) continue;

      const aIds = a.bookings.filter((x) => x.status !== "cancelled").map((x) => x.lesson_id);
      const bIds = b.bookings.filter((x) => x.status !== "cancelled").map((x) => x.lesson_id);

      if (a.tutor_id === b.tutor_id) {
        conflicts.push({
          code: "TUTOR_DOUBLE_BOOKED",
          date: a.date,
          message: `Tutor ${a.tutor_name} (${a.tutor_id}) double-booked on ${a.date} (${a.start_time} in ${a.room} vs ${b.start_time} in ${b.room})`,
          lesson_ids: [...aIds, ...bIds],
        });
      }
      if (a.room === b.room) {
        conflicts.push({
          code: "ROOM_DOUBLE_BOOKED",
          date: a.date,
          message: `Room ${a.room} double-booked on ${a.date} (${a.start_time} ${a.tutor_id} vs ${b.start_time} ${b.tutor_id})`,
          lesson_ids: [...aIds, ...bIds],
        });
      }
    }
  }

  // 4. Student overlaps across active bookings
  const activeBookings = activeSessions.flatMap((s) =>
    s.bookings
      .filter((b) => b.status !== "cancelled")
      .map((b) => ({ session: s, booking: b }))
  );
  for (let i = 0; i < activeBookings.length; i++) {
    for (let j = i + 1; j < activeBookings.length; j++) {
      const a = activeBookings[i];
      const b = activeBookings[j];
      if (a.session.date !== b.session.date) continue;
      if (
        normalizeStudentName(a.booking.student).toLowerCase() !==
        normalizeStudentName(b.booking.student).toLowerCase()
      ) {
        continue;
      }
      if (
        intervalsOverlap(
          a.session.start_min,
          a.session.duration_min,
          b.session.start_min,
          b.session.duration_min
        )
      ) {
        conflicts.push({
          code: "STUDENT_DOUBLE_BOOKED",
          date: a.session.date,
          message: `Student ${a.booking.student} double-booked on ${a.session.date} (${a.session.start_time} ${a.session.tutor_id}/${a.session.room} vs ${b.session.start_time} ${b.session.tutor_id}/${b.session.room})`,
          lesson_ids: [a.booking.lesson_id, b.booking.lesson_id],
        });
      }
    }
  }

  return conflicts;
}
