import { raw } from "hono/html";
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

const CLIENT_SCRIPT = `
async function apiCall(url, method, body) {
  const errEl = document.getElementById('action-error');
  errEl.style.display = 'none';
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.message || 'Could not complete action.';
      errEl.style.display = 'block';
      return;
    }
    window.location.reload();
  } catch (e) {
    errEl.textContent = 'Connection error: ' + e.message;
    errEl.style.display = 'block';
  }
}

document.getElementById('book-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  apiCall('/api/lessons', 'POST', {
    date: f.date.value,
    start_time: f.start_time.value,
    duration_min: Number(f.duration_min.value),
    student: f.student.value,
    tutor_id: f.tutor_id.value,
    room: f.room.value,
    is_exam_pair: f.is_exam_pair.checked,
    note: f.note.value,
  });
});

const moveDialog = document.getElementById('move-dialog');
const moveForm = document.getElementById('move-form');

document.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id, student, date, time, duration, tutor, room } = btn.dataset;
  if (action === 'cancel') {
    const reason = window.prompt('Reason for cancelling ' + student + "'s lesson (optional):", 'family cancelled');
    if (reason === null) return;
    apiCall('/api/lessons/' + id + '/cancel', 'POST', { reason });
  } else if (action === 'no-show') {
    if (!window.confirm('Mark ' + student + ' as no-show? The room and tutor slot will stay held.')) return;
    apiCall('/api/lessons/' + id + '/no-show', 'POST', {});
  } else if (action === 'move' && moveDialog && moveForm) {
    moveForm.lesson_id.value = id;
    document.getElementById('move-student-label').textContent = student;
    moveForm.date.value = date;
    moveForm.start_time.value = time;
    moveForm.duration_min.value = duration;
    moveForm.tutor_id.value = tutor;
    moveForm.room.value = room;
    moveDialog.showModal();
  }
});

moveForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const id = f.lesson_id.value;
  moveDialog.close();
  apiCall('/api/lessons/' + id, 'PATCH', {
    date: f.date.value,
    start_time: f.start_time.value,
    duration_min: Number(f.duration_min.value),
    tutor_id: f.tutor_id.value,
    room: f.room.value,
  });
});

document.getElementById('move-cancel-btn')?.addEventListener('click', () => {
  moveDialog?.close();
});
`;

export function SchedulePage({ schedule }: { schedule: DayScheduleResponse }) {
  const isTutorMode = Boolean(schedule.tutor_filter);
  const activeTutor = schedule.tutors.find((t) => t.tutor_id === schedule.tutor_filter);

  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Bright Path — {formatShortDate(schedule.date)}</title>
        <style>{`
          body { font-family: system-ui, -apple-system, sans-serif; margin: 16px auto; max-width: 1080px; padding: 0 12px; color: #111827; font-size: 14px; }
          header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px; margin-bottom: 10px; }
          h1 { font-size: 18px; margin: 0; }
          .muted { color: #6b7280; font-size: 12px; }
          .nav { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; align-items: center; }
          .pill { text-decoration: none; padding: 4px 8px; border: 1px solid #d1d5db; border-radius: 4px; color: #111827; font-size: 12px; background: #fff; }
          .pill.active { background: #111827; color: #fff; border-color: #111827; }
          .loads { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
          .chip { padding: 3px 8px; border-radius: 4px; background: #f3f4f6; font-size: 12px; }
          .chip.over { background: #fee2e2; color: #991b1b; font-weight: 600; }
          .banner { padding: 8px 10px; border-radius: 6px; margin-bottom: 10px; font-size: 13px; }
          .banner.changes { background: #fffbeb; border: 1px solid #f59e0b; }
          .banner.conflicts { background: #fef2f2; border: 1px solid #ef4444; }
          .banner.error { background: #fef2f2; border: 1px solid #dc2626; color: #991b1b; display: none; }
          .banner h2 { font-size: 13px; margin: 0 0 4px 0; }
          .banner ul { margin: 0; padding-left: 18px; }
          table { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
          th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
          th { background: #f9fafb; font-size: 12px; text-transform: uppercase; color: #4b5563; }
          tr.cancelled { opacity: 0.6; text-decoration: line-through; }
          .badge { display: inline-block; padding: 1px 6px; border-radius: 3px; font-size: 11px; font-weight: 600; }
          .badge.booked { background: #dcfce7; color: #166534; }
          .badge.cancelled { background: #f3f4f6; color: #4b5563; }
          .badge.no_show { background: #fef3c7; color: #92400e; }
          .badge.exam { background: #dbeafe; color: #1e40af; margin-left: 4px; }
          button { cursor: pointer; padding: 2px 6px; font-size: 11px; border: 1px solid #d1d5db; border-radius: 3px; background: #fff; margin-right: 4px; }
          button:hover { background: #f3f4f6; }
          form.book { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 8px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; }
          form.book input, form.book select { padding: 4px 6px; font-size: 12px; border: 1px solid #d1d5db; border-radius: 4px; }
          dialog { border: 1px solid #d1d5db; border-radius: 8px; padding: 16px; max-width: 360px; width: 90%; }
          dialog::backdrop { background: rgba(0, 0, 0, 0.35); }
          .dialog-fields { display: grid; gap: 8px; margin: 10px 0; }
          .dialog-fields label { display: grid; gap: 3px; font-size: 12px; font-weight: 600; }
          .dialog-fields input, .dialog-fields select { padding: 5px 6px; font-size: 13px; border: 1px solid #d1d5db; border-radius: 4px; }
        `}</style>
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

        <script>{raw(CLIENT_SCRIPT)}</script>
      </body>
    </html>
  );
}
