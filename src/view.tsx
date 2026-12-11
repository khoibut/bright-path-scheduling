import type {
  BookingStatus,
  ChangeType,
  DayScheduleResponse,
  LegacyConflict,
  LegacyConflictCode,
  ScheduleChange,
  TutorLoad,
} from "./types";

const QUICK_DATES = [
  { date: "2026-03-03", label: "Tue 3 Mar" },
  { date: "2026-03-04", label: "Wed 4 Mar" },
  { date: "2026-03-05", label: "Thu 5 Mar (Today)" },
  { date: "2026-03-06", label: "Fri 6 Mar" },
  { date: "2026-03-07", label: "Sat 7 Mar" },
  { date: "2026-03-08", label: "Sun 8 Mar" },
  { date: "2026-03-09", label: "Mon 9 Mar (Closed)" },
  { date: "2026-03-10", label: "Tue 10 Mar" },
];

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const STATUS_LABELS: Record<BookingStatus, string> = {
  booked: "Booked",
  cancelled: "Cancelled",
  no_show: "No-show",
};

const CHANGE_LABELS: Record<ChangeType, string> = {
  added: "Added",
  moved: "Moved",
  cancelled: "Cancelled",
  no_show: "No-show",
};

const CONFLICT_LABELS: Record<LegacyConflictCode, string> = {
  STUDENT_DOUBLE_BOOKED: "Double-booked student",
  TUTOR_DOUBLE_BOOKED: "Double-booked tutor",
  ROOM_DOUBLE_BOOKED: "Double-booked room",
  TUTOR_DAILY_LIMIT_EXCEEDED: "Tutor over daily limit",
  CLOSED_MONDAY: "Closed Monday",
};

function formatShortDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${SHORT_DAYS[dt.getUTCDay()]} ${d} ${SHORT_MONTHS[m - 1]}`;
}

function formatDateTime(iso: string): string {
  return `${formatShortDate(iso.slice(0, 10))}, ${iso.slice(11, 16)}`;
}

function formatRoom(room: string): string {
  return room.startsWith("R") ? `Room ${room.slice(1)}` : room;
}

function humanizeMessage(text: string, tutors: TutorLoad[]): string {
  let out = text.replace(/\bR([1-6])\b/g, "Room $1");
  for (const t of tutors) {
    out = out.replace(new RegExp(`\\s*\\(${t.tutor_id}\\)`, "g"), "");
    out = out.replace(new RegExp(`\\b${t.tutor_id}\\b`, "g"), t.tutor_name);
  }
  return out;
}

function formatChangeSummary(c: ScheduleChange, tutors: TutorLoad[]): string {
  const before = c.before_json ? JSON.parse(c.before_json) : null;
  const after = c.after_json ? JSON.parse(c.after_json) : null;
  const tutorName = (id: string) => tutors.find((t) => t.tutor_id === id)?.tutor_name ?? id;

  if (c.change_type === "cancelled" && before) {
    return `${before.student} (${before.start_time}, ${formatRoom(before.room)}) cancelled at ${c.changed_at.slice(11, 16)}${c.reason ? ` — ${c.reason}` : ""}`;
  }
  if (c.change_type === "moved" && before && after) {
    return `${before.student}: ${formatShortDate(before.date)} ${before.start_time} (${tutorName(before.tutor_id)}, ${formatRoom(before.room)}) → ${formatShortDate(after.date)} ${after.start_time} (${tutorName(after.tutor_id)}, ${formatRoom(after.room)})`;
  }
  if (c.change_type === "added" && after) {
    return `${after.student} added at ${after.start_time} (${formatRoom(after.room)})`;
  }
  if (c.change_type === "no_show" && before) {
    return `${before.student} marked no-show (room and slot stay held)`;
  }
  return c.reason || CHANGE_LABELS[c.change_type];
}

function formatConflictMessage(c: LegacyConflict, tutors: TutorLoad[]): string {
  return humanizeMessage(c.message, tutors);
}

export function SchedulePage({ schedule }: { schedule: DayScheduleResponse }) {
  const isTutorMode = Boolean(schedule.tutor_filter);
  const activeTutor = schedule.tutors.find((t) => t.tutor_id === schedule.tutor_filter);

  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Bright Path — {formatShortDate(schedule.date)}</title>
        <link rel="stylesheet" href="/styles.css" />
      </head>
      <body>
        <header>
          <div>
            <h1>
              Bright Path — {formatShortDate(schedule.date)}
              {isTutorMode && activeTutor ? ` · ${activeTutor.tutor_name}` : ""}
              {schedule.is_closed_day ? " (Closed Monday)" : ""}
            </h1>
            <div class="muted">
              Demo date: {formatDateTime(schedule.now)} ·{" "}
              {schedule.is_post_cutoff
                ? `Schedule locked since ${formatDateTime(schedule.cutoff_at)} (late changes highlighted)`
                : `Open for edits until ${formatDateTime(schedule.cutoff_at)}`}
            </div>
          </div>
          <div class="nav" style="margin-bottom:0">
            <a class={`pill ${!isTutorMode ? "active" : ""}`} href={`/?date=${schedule.date}`}>
              Owner / Desk
            </a>
            {schedule.tutors.map((t) => (
              <a
                class={`pill ${schedule.tutor_filter === t.tutor_id ? "active" : ""}`}
                href={`/?date=${schedule.date}&tutor=${t.tutor_id}`}
              >
                {t.tutor_name}
              </a>
            ))}
          </div>
        </header>

        <div class="nav">
          {QUICK_DATES.map((d) => (
            <a
              class={`pill ${schedule.date === d.date ? "active" : ""}`}
              href={`/?date=${d.date}${schedule.tutor_filter ? `&tutor=${schedule.tutor_filter}` : ""}`}
            >
              {d.label}
            </a>
          ))}
        </div>

        <div class="loads">
          {schedule.tutors.map((t) => (
            <span class={`chip ${t.over_limit ? "over" : ""}`}>
              {t.tutor_name}: {t.active_sessions}/{t.max_sessions} lessons
            </span>
          ))}
        </div>

        <div id="action-error" class="banner error"></div>

        {schedule.post_cutoff_changes.length > 0 && (
          <div class="banner changes">
            <h2>Late Changes (After 16:00 Cut-Off · {schedule.post_cutoff_changes.length})</h2>
            <ul>
              {schedule.post_cutoff_changes.map((c) => (
                <li>
                  <strong>{CHANGE_LABELS[c.change_type]}</strong> · {c.tutor_name}:{" "}
                  {formatChangeSummary(c, schedule.tutors)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {schedule.legacy_conflicts.length > 0 && (
          <div class="banner conflicts">
            <h2>Schedule Conflicts to Fix ({schedule.legacy_conflicts.length})</h2>
            <ul>
              {schedule.legacy_conflicts.map((c) => (
                <li>
                  <strong>{CONFLICT_LABELS[c.code]}:</strong>{" "}
                  {formatConflictMessage(c, schedule.tutors)}
                </li>
              ))}
            </ul>
          </div>
        )}

        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Room</th>
              <th>Tutor</th>
              <th>Student</th>
              <th>Status</th>
              <th>Note</th>
              {!isTutorMode && <th>Actions</th>}
            </tr>
          </thead>
          <tbody>
            {schedule.sessions.length === 0 ? (
              <tr>
                <td colspan={isTutorMode ? 6 : 7} class="muted">
                  No lessons scheduled for this view.
                </td>
              </tr>
            ) : (
              schedule.sessions.flatMap((s) =>
                s.bookings.map((b) => (
                  <tr class={b.status === "cancelled" ? "cancelled" : ""}>
                    <td>
                      {s.start_time}–{s.end_time} ({s.duration_min}m)
                    </td>
                    <td>{formatRoom(s.room)}</td>
                    <td>{s.tutor_name}</td>
                    <td>
                      <strong>{b.student}</strong>
                      {s.is_exam_pair && <span class="badge exam">Exam Pair</span>}
                    </td>
                    <td>
                      <span class={`badge ${b.status}`}>{STATUS_LABELS[b.status]}</span>
                    </td>
                    <td class="muted">
                      {b.note ||
                        (b.cancelled_at ? `Cancelled at ${b.cancelled_at.slice(11, 16)}` : "")}
                    </td>
                    {!isTutorMode && (
                      <td>
                        {b.status === "booked" && (
                          <>
                            <button
                              type="button"
                              data-action="move"
                              data-id={b.lesson_id}
                              data-student={b.student}
                              data-date={s.date}
                              data-time={s.start_time}
                              data-duration={String(s.duration_min)}
                              data-tutor={s.tutor_id}
                              data-room={s.room}
                            >
                              Move
                            </button>
                            <button
                              type="button"
                              data-action="cancel"
                              data-id={b.lesson_id}
                              data-student={b.student}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              data-action="no-show"
                              data-id={b.lesson_id}
                              data-student={b.student}
                            >
                              No-show
                            </button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))
              )
            )}
          </tbody>
        </table>

        {!isTutorMode && (
          <>
            <form id="book-form" class="book">
              <strong>New Booking:</strong>
              <input type="date" name="date" value={schedule.date} required />
              <input type="time" name="start_time" value="14:00" required />
              <select name="duration_min">
                <option value="60">60 min</option>
                <option value="90">90 min</option>
              </select>
              <input type="text" name="student" placeholder="Student name" required />
              <select name="tutor_id">
                {schedule.tutors.map((t) => (
                  <option value={t.tutor_id}>{t.tutor_name}</option>
                ))}
              </select>
              <select name="room">
                {["R1", "R2", "R3", "R4", "R5", "R6"].map((r) => (
                  <option value={r}>{formatRoom(r)}</option>
                ))}
              </select>
              <label style="font-size:12px">
                <input type="checkbox" name="is_exam_pair" /> Exam pair
              </label>
              <input type="text" name="note" placeholder="Note (optional)" />
              <button type="submit" style="padding:4px 10px;background:#111827;color:#fff;">
                Book
              </button>
            </form>

            <dialog id="move-dialog">
              <form id="move-form">
                <input type="hidden" name="lesson_id" />
                <strong>
                  Move Lesson — <span id="move-student-label"></span>
                </strong>
                <div class="dialog-fields">
                  <label>
                    Date
                    <input type="date" name="date" required />
                  </label>
                  <label>
                    Start Time
                    <input type="time" name="start_time" required />
                  </label>
                  <label>
                    Duration
                    <select name="duration_min">
                      <option value="60">60 min</option>
                      <option value="90">90 min</option>
                    </select>
                  </label>
                  <label>
                    Tutor
                    <select name="tutor_id">
                      {schedule.tutors.map((t) => (
                        <option value={t.tutor_id}>{t.tutor_name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Room
                    <select name="room">
                      {["R1", "R2", "R3", "R4", "R5", "R6"].map((r) => (
                        <option value={r}>{formatRoom(r)}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <div style="display:flex;justify-content:flex-end;gap:6px">
                  <button type="button" id="move-cancel-btn">
                    Cancel
                  </button>
                  <button type="submit" style="padding:4px 10px;background:#111827;color:#fff;">
                    Save Move
                  </button>
                </div>
              </form>
            </dialog>
          </>
        )}

        <script src="/app.js" defer></script>
      </body>
    </html>
  );
}
