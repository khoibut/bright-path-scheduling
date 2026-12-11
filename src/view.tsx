import { raw } from "hono/html";
import type { DayScheduleResponse, ScheduleChange } from "./types";

const QUICK_DATES = [
  { date: "2026-03-03", label: "Tue 03" },
  { date: "2026-03-04", label: "Wed 04" },
  { date: "2026-03-05", label: "Thu 05 (Today)" },
  { date: "2026-03-06", label: "Fri 06" },
  { date: "2026-03-07", label: "Sat 07" },
  { date: "2026-03-08", label: "Sun 08" },
  { date: "2026-03-09", label: "Mon 09 (Closed)" },
  { date: "2026-03-10", label: "Tue 10" },
];

function formatChangeSummary(c: ScheduleChange): string {
  const before = c.before_json ? JSON.parse(c.before_json) : null;
  const after = c.after_json ? JSON.parse(c.after_json) : null;
  if (c.change_type === "cancelled" && before) {
    return `${before.student} (${before.start_time}, ${before.room}) cancelled at ${c.changed_at.slice(11, 16)}${c.reason ? ` — ${c.reason}` : ""}`;
  }
  if (c.change_type === "moved" && before && after) {
    return `${before.student}: ${before.date} ${before.start_time} ${before.tutor_id}/${before.room} -> ${after.date} ${after.start_time} ${after.tutor_id}/${after.room}`;
  }
  if (c.change_type === "added" && after) {
    return `${after.student} added at ${after.start_time} (${after.room})`;
  }
  if (c.change_type === "no_show" && before) {
    return `${before.student} marked no-show (slot remains held)`;
  }
  return c.reason || c.change_type;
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
      errEl.textContent = (data.code ? data.code + ': ' : '') + (data.message || 'Request failed');
      errEl.style.display = 'block';
      return;
    }
    window.location.reload();
  } catch (e) {
    errEl.textContent = 'Network error: ' + e.message;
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

document.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id, date: curDate, time: curTime, tutor: curTutor, room: curRoom } = btn.dataset;
  if (action === 'cancel') {
    const reason = window.prompt('Cancellation reason (optional):', 'family cancelled');
    if (reason === null) return;
    apiCall('/api/lessons/' + id + '/cancel', 'POST', { reason });
  } else if (action === 'no-show') {
    if (!window.confirm('Mark ' + id + ' as no-show? (Room & slot stay blocked)')) return;
    apiCall('/api/lessons/' + id + '/no-show', 'POST', {});
  } else if (action === 'move') {
    const date = window.prompt('New date (YYYY-MM-DD):', curDate);
    if (date === null) return;
    const start_time = window.prompt('New start time (HH:MM):', curTime);
    if (start_time === null) return;
    const tutor_id = window.prompt('Tutor ID (T1-T3):', curTutor);
    if (tutor_id === null) return;
    const room = window.prompt('Room (R1-R6):', curRoom);
    if (room === null) return;
    apiCall('/api/lessons/' + id, 'PATCH', { date, start_time, tutor_id, room });
  }
});
`;

export function SchedulePage({ schedule }: { schedule: DayScheduleResponse }) {
  const isTutorMode = Boolean(schedule.tutor_filter);

  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Bright Path — {schedule.date}</title>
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
        `}</style>
      </head>
      <body>
        <header>
          <div>
            <h1>
              Bright Path — {schedule.date} ({schedule.weekday})
              {schedule.is_closed_day ? " [CLOSED MONDAY]" : ""}
            </h1>
            <div class="muted">
              Pinned clock: {schedule.now} · 16:00 cut-off: {schedule.cutoff_at}{" "}
              ({schedule.is_post_cutoff ? "PAST CUT-OFF — edits logged" : "pre-cut-off"})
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
                {t.tutor_name} ({t.tutor_id})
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
              {t.tutor_name} ({t.tutor_id}): {t.active_sessions}/{t.max_sessions}
            </span>
          ))}
        </div>

        <div id="action-error" class="banner error"></div>

        {schedule.post_cutoff_changes.length > 0 && (
          <div class="banner changes">
            <h2>Changes After 16:00 Cut-Off ({schedule.post_cutoff_changes.length})</h2>
            <ul>
              {schedule.post_cutoff_changes.map((c) => (
                <li>
                  <strong>[{c.change_type.toUpperCase()}]</strong> {c.lesson_id} ({c.tutor_name}):{" "}
                  {formatChangeSummary(c)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {schedule.legacy_conflicts.length > 0 && (
          <div class="banner conflicts">
            <h2>Legacy Seed Conflicts Detected ({schedule.legacy_conflicts.length})</h2>
            <ul>
              {schedule.legacy_conflicts.map((c) => (
                <li>
                  <strong>{c.code}</strong> ({c.lesson_ids.join(", ")}): {c.message}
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
              <th>Student &amp; Lesson</th>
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
                    <td>{s.room}</td>
                    <td>
                      {s.tutor_name} ({s.tutor_id})
                    </td>
                    <td>
                      <strong>{b.student}</strong> <span class="muted">({b.lesson_id})</span>
                      {s.is_exam_pair && <span class="badge exam">Exam Pair</span>}
                    </td>
                    <td>
                      <span class={`badge ${b.status}`}>{b.status}</span>
                    </td>
                    <td class="muted">{b.note || (b.cancelled_at ? `cancelled ${b.cancelled_at}` : "")}</td>
                    {!isTutorMode && (
                      <td>
                        {b.status === "booked" && (
                          <>
                            <button
                              type="button"
                              data-action="move"
                              data-id={b.lesson_id}
                              data-date={s.date}
                              data-time={s.start_time}
                              data-tutor={s.tutor_id}
                              data-room={s.room}
                            >
                              Move
                            </button>
                            <button type="button" data-action="cancel" data-id={b.lesson_id}>
                              Cancel
                            </button>
                            <button type="button" data-action="no-show" data-id={b.lesson_id}>
                              No-Show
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
                <option value={t.tutor_id}>
                  {t.tutor_id} — {t.tutor_name}
                </option>
              ))}
            </select>
            <select name="room">
              {["R1", "R2", "R3", "R4", "R5", "R6"].map((r) => (
                <option value={r}>{r}</option>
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
        )}

        <script>{raw(CLIENT_SCRIPT)}</script>
      </body>
    </html>
  );
}
