# Decisions — Bright Path Learning Centre

## 1. Read the Situation

### Questions for the Owner First (and How Each Answer Changes the Build)

1. **Are Mai's "exam pairs" (2 students, 1 tutor, 1 room at half price) officially allowed?**
   - **If yes:** We must model a teaching `session` (tutor + room + time) separately from student `bookings` (1–2 students) so conflict checks allow exam pairs, and clarify whether an exam pair counts as 1 or 2 toward a tutor's 6-per-day cap.
   - **If no:** We enforce a strict 1-student-per-room-and-tutor rule at the database/API level.

2. **When is tomorrow's schedule actually considered "told to the tutor" — at the 16:00 cut-off, or when Mai sends it at 07:00?**
   - **If 16:00:** The system snapshots/locks tomorrow's schedule at 16:00 today, and any later edit (including overnight cancellations) is flagged as a post-cut-off change.
   - **If 07:00:** The change-tracking baseline starts from an explicit morning "published/sent" timestamp instead.

3. **Are the 6-bookings/day tutor cap and Monday closure hard blocks or soft rules with an override?**
   - **If hard blocks:** Both rules are strictly rejected on write (meaning `T1` having 7 lessons on `2026-03-06` and `L032` moving to Monday `2026-03-09` would no longer be allowed).
   - **If soft rules:** Physical impossibilities (a student, tutor, or room in two places at once) stay hard blocks, while policy limits require an explicit override reason.

4. **How do tutors actually track their lessons once Mai messages them — do they copy them into a personal calendar/reminder app, or just re-check the WhatsApp thread?**
   - **If they re-check WhatsApp:** Version confusion is the main failure, so a single canonical "today + post-cut-off changes" view/endpoint solves it.
   - **If they copy into personal reminders:** A passive update in our tool won't stop a tutor from driving in; we would need active change alerts or a live calendar feed (`.ics`/calendar sync) rather than expecting tutors to poll.

5. **Is 4-hour late-cancellation billing in scope for v1, or only scheduling and availability?**
   - **If in scope:** We must track who cancelled (`family` vs. `tutor`, e.g., `L017` `tutor sick`), fee liability, and half-price exam-pair pricing.
   - **If out of scope:** We only track `status` (`booked` / `cancelled` / `no_show`) and `cancelled_at` so cancellations free rooms/slots and no-shows do not.

6. **What are exact operating hours for "mid-morning to mid-evening", and is any turnaround buffer needed between lessons?**
   - **Changes the build:** Sets time-of-day validation bounds (the export includes `09:00` starts and `20:30–21:30` finishes) and whether back-to-back lessons with zero gap are valid.

---

### Where the Brief Contradicts Itself (and Chosen Reading)

- **1-to-1 lessons & 1 lesson per room vs. exam pairs (`L009`/`L010`):**
  - *Conflict:* The brief states lessons are one-to-one and a room holds one lesson at a time, yet Mai runs two-student exam pairs most weeks (`L009` & `L010` share `T1`, `R1`, `2026-03-04 11:00`, `90 min`, note `exam pair - half price`).
  - *Chosen reading:* One room holds **one teaching session** at a time (normally 1 student, optionally 2 if marked as an exam pair). Treating every row as a strict 1-student room lock would break a real weekly practice.

- **16:00 cut-off vs. 07:00 morning routine:**
  - *Conflict:* Tomorrow's schedule is supposedly final at 16:00 today, yet Mai opens the sheet at 07:00 the next morning to tell tutors their day—missing nighttime cancellations.
  - *Chosen reading:* **16:00 the day prior** is the intended cut-off; any booking, move, or cancellation occurring after 16:00 the day before must be preserved and surfaced as an explicit change rather than silently overwriting the schedule. Note that this is separate from the 4-hour billing window (e.g., `L005` on `2026-03-03 14:00`, cancelled at `08:15`, is free under the 4-hour rule at 5h 45m prior, yet still a post-cut-off change under the 16:00 day-before rule).

- **Stated operating rules vs. `lessons_export.csv`:**
  - *Closed Monday vs. `L032`:* Closed Monday for cleaning, yet `L032` ran Monday `2026-03-09` (*"moved from Sunday at the family's request"*).
  - *Max 6/day vs. `2026-03-06`:* `T1` has 7 bookings on Friday (`L018, L021, L022, L024, L025, L026, L027`).
  - *Double-bookings:* Student `Le Minh Chau` is double-booked on `2026-03-04 09:00` (`L007`/`L008`); Tutor `T1` is booked in `R1` and `R2` simultaneously on `2026-03-10 09:00` (`L033`/`L034`).
  - *Chosen reading:* Student/tutor/room double-bookings, Monday bookings, and >6 tutor lessons/day are rule violations the system must prevent on **new** writes, while existing violations in the seed export are loaded visibly (flagged rather than silently dropped).

- **4-hour late cancellation rule vs. tutor-initiated cancellations (`L017`):**
  - *Conflict:* The rule only defines late cancellation fees when *a family* cancels inside 4 hours, yet `L017` was cancelled 80 minutes before start due to `tutor sick`.
  - *Chosen reading:* Any `cancelled` lesson frees the room and slot regardless of who cancelled; billing rules for family vs. tutor fault are kept out of scheduling enforcement.

---

### Assumptions Invented

- **Rooms & tutors:** The centre has 6 rooms and 12 tutors per the brief, though the sample export only includes 3 tutors (`T1`–`T3` in `tutors.csv`) and 3 rooms (`R1`–`R3` in `lessons_export.csv`). We assume the remaining rooms follow the same naming (`R4`–`R6`) and treat the 6-room set as valid.
- **Student identity:** Without a `student_id` column in the export, students are matched by exact normalized name string.
- **Operating hours & intervals:** "Mid-morning to mid-evening" covers `08:00–22:00` (accommodating `09:00` starts and `L027` ending at `21:30`). Lesson intervals are half-open `[start, end)`, so back-to-back bookings (`10:30–11:30` and `11:30–12:30`) do not conflict.
- **Load cap counting:** The 6-per-day tutor limit counts active/held teaching sessions (`booked` and `no_show`), excludes `cancelled` lessons (since cancelling frees the slot), and counts an exam pair as **1 teaching session** toward the daily cap.
- **Seed import vs. write validation:** Historical export rows that violate rules are imported and surfaced as detected conflicts rather than rejected at boot; validation applies to all new creates/updates.


---

## 2. Choose What to Build

### Candidate Features

1. **Conflict-safe schedule & post-16:00 change manager (API + hosted daily/tutor view):** Create, move, cancel, and mark no-shows with rule enforcement, an immutable post-cut-off change log, and one zero-scroll live view for the owner and tutors.
2. **Automated outbound tutor alerts (WhatsApp / `.ics` calendar feed):** Push daily schedules and real-time cancellation alerts directly to tutors.
3. **Overnight family self-service cancellation intake:** Let families submit nighttime cancellations directly so Mai is not catching up at 07:00 after tutors have left home.
4. **Waitlist & slot-backfill assistant:** When a cancellation frees a slot, prompt staff with which waiting or later family to offer it to.
5. **4-hour late-cancellation billing & tutor payroll tracker:** Compute family charges, no-show fees, tutor-sick waivers (`L017`), and half-price exam-pair pricing.
6. **Recurring term schedules & multi-week planning grid:** Manage repeating weekly bookings across a full term.

### The One Feature Chosen — and Why

**Chosen feature: #1 — Conflict-Safe Schedule & Post-16:00 Change Manager** (REST API + thin hosted daily/tutor view on Cloudflare Workers with a SQLite-backed Durable Object).

- **Foundation for everything else:** Alerts, backfill, billing, and family self-service all depend on a trustworthy source of truth first; automating WhatsApp messages on top of a broken spreadsheet just sends wrong schedules faster.
- **Removes the 8-week bus factor:** Moves conflict checks (student/tutor/room overlaps), exam-pair rules, Monday closure, and the 6-session/day tutor cap out of Mai's head into code and database constraints anyone can operate safely.
- **Solves the three loudest daily pains in one vertical slice:**
  1. Blocks the double-bookings the owner called a system-breaking failure.
  2. Gives the non-technical owner a hosted, zero-scroll "Today" URL (no local setup, no raw JSON).
  3. Gives each tutor one canonical phone link (`/?tutor=T1`) highlighting post-16:00 changes instead of conflicting WhatsApp corrections.
- **Fits the zero-budget constraint:** Runs at $0/month on Cloudflare's free tier without inactivity pausing, while still running locally in one command for development and review.

### What We Leave Broken by Choosing It

- **No active push/WhatsApp notifications:** Post-16:00 changes appear immediately on the live link, but a tutor who forgets to check before leaving home—or copied the day into a personal reminder app—will not get an active ping.
- **Overnight intake gap:** Families still message Mai on WhatsApp at night; the schedule only updates once staff record the cancellation.
- **Manual slot backfill:** Staff still have to remember to offer newly freed slots to the tutor's next family.
- **No billing or payroll:** We track `status` and `cancelled_at` for room/slot availability, not 4-hour late fees, tutor-sick exemptions (`L017`), or half-price exam-pair invoices.
- **No authentication or role permissions:** Tutor view (`/?tutor=T1`) is read-only by convention rather than login-protected.
- **Single-day view only:** No recurring booking series or multi-week calendar grid.


---

## 3. Design and Build

### Pinned Date / Clock

- **Pinned "now":** `2026-03-05T17:00:00+07:00` (Thursday, 17:00 Da Nang time — inside the `2026-03-03` to `2026-03-10` export week).
- **Why this timestamp:**
  - **Today (`2026-03-05`)** immediately displays active lessons, a `no_show` (`L015`), and a post-cut-off cancellation (`L017`).
  - **Tomorrow (`2026-03-06`)** is already past its `16:00` cut-off (so live edits/cancellations for Friday immediately trigger post-cut-off change logging) and surfaces `T1`'s legacy 7-lesson overload.
  - **Saturday (`2026-03-07`)** is still before its cut-off, letting reviewers contrast pre-cut-off vs. post-cut-off writes.

### Data Model (SQLite inside a Single-Centre Durable Object)

Four tables inside one SQLite-backed Cloudflare Durable Object (`ScheduleDO`, routed via `getByName("bright-path")`):

1. **`tutors`** — `tutor_id` (PK), `tutor_name`, `subject`, `phone`.
2. **`sessions`** — Represents one teaching slot occupied by one tutor in one room:
   - `session_id` (PK), `date` (`YYYY-MM-DD`), `start_min` (minutes since midnight), `duration_min` (`60` or `90`), `tutor_id` (FK -> `tutors`), `room` (`R1`–`R6`), `is_exam_pair` (`0`/`1`), `is_active` (`0`/`1`, stays `1` while any booking in the session is `booked` or `no_show`, drops to `0` when all bookings are `cancelled`), `is_legacy_seed` (`0`/`1`).
   - Separating `sessions` from `bookings` cleanly models Mai's two-student exam pairs (`L009`/`L010` share one `session_id` with `is_exam_pair = 1`) and naturally counts an exam pair as **1 teaching session** toward the 6/day tutor cap.
3. **`bookings`** — Represents one student's booking (preserving `lesson_id` `L001`–`L034` from the export):
   - `lesson_id` (PK), `session_id` (FK -> `sessions`), `student`, `status` (`booked` | `cancelled` | `no_show`), `cancelled_at` (ISO-8601 `+07:00`, nullable), `note`, `created_at`, `updated_at`.
4. **`schedule_changes`** — Append-only audit log for post-16:00 cut-off mutations:
   - `change_id` (PK), `lesson_id` (FK -> `bookings`), `affected_date`, `tutor_id` (FK -> `tutors`), `change_type` (`added` | `moved` | `cancelled` | `no_show`), `before_json`, `after_json`, `reason`, `changed_at`.

```mermaid
erDiagram
  tutors ||--o{ sessions : teaches
  tutors ||--o{ schedule_changes : notified_of
  sessions ||--|{ bookings : holds_1_or_2
  bookings ||--o{ schedule_changes : records

  tutors {
    TEXT tutor_id PK
    TEXT tutor_name
    TEXT subject
    TEXT phone
  }
  sessions {
    TEXT session_id PK
    TEXT date
    INT start_min
    INT duration_min
    TEXT tutor_id FK
    TEXT room
    INT is_exam_pair
    INT is_active
    INT is_legacy_seed
  }
  bookings {
    TEXT lesson_id PK
    TEXT session_id FK
    TEXT student
    TEXT status
    TEXT cancelled_at
    TEXT note
  }
  schedule_changes {
    INT change_id PK
    TEXT lesson_id FK
    TEXT affected_date
    TEXT tutor_id FK
    TEXT change_type
    TEXT before_json
    TEXT after_json
    TEXT changed_at
  }
```

### Representing a Booking Cancelled or Moved After the Tutor Was Told

- **Never hard-delete rows.**
- **Cut-off calculation:** For any lesson on `date`, the cut-off is `(date - 1 day) at 16:00+07:00`. Any mutation occurring after that timestamp (including seed cancellations like `L005` at `08:15` and `L017` at `14:40`) writes an immutable row to `schedule_changes` inside the same SQLite transaction.
- **Cancelled after cut-off:** `bookings.status` becomes `'cancelled'` with `cancelled_at = now`. If no other active student remains in the session (for exam pairs), `sessions.is_active` becomes `0` so the room and tutor slot are immediately freed. A `cancelled` row in `schedule_changes` preserves the exact slot the tutor had been told about.
- **Moved after cut-off:** The booking is detached from its old session (setting the old session `is_active = 0` if empty) and attached to a new validated session. A `moved` row with `before_json` -> `after_json` is recorded against the **original `affected_date` and `tutor_id`** (and also against the destination date/tutor if different and past cut-off), so a moved lesson never silently disappears from what the tutor already saw.

### Rules Enforced in the Database vs. in Code (and Why)

| Rule | Where Enforced | Why |
|---|---|---|
| Valid tutor/session/lesson references | **Database** (`FOREIGN KEY`) | Structural integrity cannot be bypassed by any code path. |
| Valid duration (`60`/`90`), rooms (`R1`–`R6`), operating hours (`08:00–22:00`), status enum, `cancelled_at` set iff `status = 'cancelled'` | **Database** (`CHECK`) | Single-row invariants belong in the schema so bad state is impossible. |
| Closed on Mondays (`strftime('%w', date) != '1'`) | **Database** (`CHECK (is_legacy_seed = 1 OR strftime('%w', date) != '1')`) | Hard-blocks all new Monday writes while still allowing legacy row `L032` to load visibly from the CSV seed. |
| Exact-start slot uniqueness & no duplicate student in same session | **Database** (partial `UNIQUE` indexes on active non-legacy rows) | Fast DB safety net against exact duplicate inserts. |
| Variable-duration overlap (`[start, end)`) for student, tutor, and room (respecting exam pairs) | **Code** (inside `ctx.storage.transactionSync()`) | SQLite lacks Postgres `EXCLUDE USING gist` range constraints; checking half-open overlaps inside a serialized `transactionSync()` prevents race conditions while keeping exam-pair logic readable. |
| Max 6 active sessions per tutor per day & exam-pair max 2 students | **Code** (inside `ctx.storage.transactionSync()`) | SQLite `CHECK` constraints cannot run cross-row `COUNT(*)` aggregates; running inside `transactionSync()` guarantees atomic enforcement. |
| 16:00 cut-off detection & legacy conflict scanning | **Code** (`src/rules.ts`) | Depends on pinned/current clock (`+07:00`) and produces structured human-readable conflict reports. |

### API Shape

- `GET /api/schedule?date=YYYY-MM-DD&tutor_id=T1` — Returns the day's schedule (`date`, `now`, `cutoff_at`, `is_post_cutoff`, `tutors` with daily load `x/6`, `sessions` with nested student bookings, `post_cutoff_changes`, and `legacy_conflicts`). Defaults `date` to pinned today (`2026-03-05`).
- `POST /api/lessons` — Books a new 1-to-1 lesson (or joins/creates a 2-student exam pair with `is_exam_pair: true`). Returns `201` on success or `400`/`409` with structured violation code and explanation.
- `PATCH /api/lessons/:lessonId` — Moves/reschedules a `booked` lesson (`date`, `start_time`, `duration_min`, `tutor_id`, `room`, `is_exam_pair`, `note`), re-checking all rules and recording a `moved` entry if past cut-off.
- `POST /api/lessons/:lessonId/cancel` — Cancels a `booked` lesson (`{ reason? }`), freeing the room/slot (when no exam-pair partner remains) and logging a `cancelled` entry if past cut-off.
- `POST /api/lessons/:lessonId/no-show` — Marks a `booked` lesson as `no_show` (keeps room and tutor slot occupied) and logs a `no_show` entry if past cut-off.
- `GET /` — Thin server-rendered HTML view (`hono/jsx`) calling the same schedule store: Owner/Front-desk daily view with Book/Move/Cancel/No-Show controls (`/`), and read-only Tutor daily view (`/?tutor=T1`).

### One Endpoint Rejected — and Why

- **Rejected:** `DELETE /api/lessons/:lessonId`
- **Why:** Hard-deleting a booking would silently erase what a tutor was already told after the 16:00 cut-off—recreating the exact failure mode Bright Path is trying to eliminate. All cancellations must go through `POST /api/lessons/:lessonId/cancel` so the booking remains in history, frees its slot cleanly, and surfaces in `post_cutoff_changes`.


---

## 4. Reflect

### What I Would Build Next With Another Week

- **Pre-launch access control (Day 1):** Put Cloudflare Access (or a staff PIN) in front of Owner/Desk writes and issue unguessable read-only tokens per tutor before real children's names touch a public URL.
- **Overnight cancellation intake + active alerts:** Add signed one-click family cancellation links (showing the 4-hour late-fee notice up front) and automated WhatsApp or live `.ics` calendar updates on post-16:00 changes so tutors never drive in even if they forget to check their link.
- **Recurring weekly schedules ("Copy last week"):** ~200 families take repeating weekly slots; a one-click week copy removes repetitive manual re-entry for Mai and her replacement.
- **Backfill suggestions & billing ledger:** When a cancellation frees a slot, surface the tutor's next student/waitlist candidate; layer 4-hour fee liability, tutor-sick waivers (`L017`), and half-price exam-pair totals onto the existing `status` and `cancelled_at` fields.

### What I Know Is Weak

- **No authentication on the live URL:** Anyone with the Workers URL can currently view all bookings and call write endpoints—fine for anonymised synthetic seed data, not acceptable for real families without gating.
- **No versioned schema migrations:** `src/schema.ts` relies on `CREATE TABLE IF NOT EXISTS`; adding billing or auth columns in production requires a `PRAGMA user_version` migration runner inside `blockConcurrencyWhile`.
- **String-matched student names & static tutor roster:** Matching students by `lower(trim(student))` (because the export has no `student_id`) would falsely flag two different Vietnamese students sharing a full name as a double-booking; tutors also have no CRUD UI/API yet.
- **Passive post-16:00 visibility & demo clock:** Tutors must remember to open their link before leaving home, `PINNED_NOW` is hard-coded to the export week instead of real wall-clock time, quick-date buttons are fixed to `2026-03-03..10`, and Cancel/No-show still use browser `prompt`/`confirm` dialogs.
- **Staggered range overlaps enforced in code, not DB:** SQLite partial `UNIQUE` indexes only guard identical `start_min` slots (and exclude `is_legacy_seed = 1` rows); staggered overlaps (`09:00–10:30` vs. `10:00–11:00`) depend on serialized `transactionSync()` checks rather than Postgres `EXCLUDE USING gist` range constraints.
- **Cloudflare DO coupling & backups:** Using `ctx.storage.sql` keeps hosting at $0/month with strong consistency, but couples storage to Cloudflare's SQLite API and has no automated off-platform backup export yet (e.g., a daily alarm snapshotting to R2).
- **Dual seed-CSV source:** Cold-boot auto-seeding embeds CSV text in `src/seed-data.ts` while `scripts/seed.mjs` reads `tutors.csv` and `lessons_export.csv` from disk, so those copies could drift unless unified or parity-tested.

### Where My AI Assistant Helped

- **Discussion, debate, and edge-case verification:** Acted as a sounding board to unpack contradictions in the brief (exam pairs vs. 1-to-1, the 4-hour billing window vs. the 16:00 cut-off, tutor-sick exceptions, and keeping internal IDs like `L013`/`T1` in the API instead of the front-desk UI), and programmatically audited all 34 rows of `lessons_export.csv` so no hidden overlap was missed.
- **Clarifying technical & platform details:** Verified live docs to compare Cloudflare D1, Supabase (7-day free-tier pause), and SQLite-backed Durable Objects (free-tier inclusion + synchronous `transactionSync()`), and clarified unfamiliar Hono / Workers mechanics (`hono/jsx`, `wrangler.jsonc`, static assets).
- **Rapid code and test generation:** Accelerated scaffolding the TypeScript + Hono + SQLite Durable Object stack, writing the SQL DDL/queries, and generating 13 integration tests running inside the real `workerd` runtime via `@cloudflare/vitest-plugin`.
- **Fast refactoring after review:** Quickly split inline CSS/JS into `public/` and decomposed the initial 1,100-line `ScheduleDO` into `src/queries.ts`, `src/seed.ts`, and a leaner `src/schedule-do.ts` without breaking tests.

### One AI Suggestion I Threw Away — and Why I Was Right To

- **Suggestion rejected:** Keep the tool **local-only (no deployment)** and ship an **API-only JSON surface** where staff would make updates via API requests while leaving hosting and a front-desk UI for later.
- **Why rejecting it was right:** Bright Path's owner is non-technical (*"open the laptop and see today. Not scroll. See it"*) and Mai is a receptionist going on leave in 8 weeks—expecting them to run a local dev server, read raw JSON, or send Postman requests is completely impractical and worse than their spreadsheet. Deploying at $0/month on Cloudflare Workers with a thin, jargon-free HTML view over the exact same REST API made the tool genuinely usable by the owner, Mai, and tutors (`/?tutor=T1`) while still running locally in one command (`npm run dev`) for engineering review.
- **Smaller follow-up pushbacks that also paid off:** Removing a ceremonial `app.delete` 405 handler for an endpoint we explicitly rejected, stripping raw internal IDs (`L013`, `STUDENT_DOUBLE_BOOKED`) out of the front-desk HTML, and moving inline backtick CSS/JS out of `src/view.tsx` into real static files under `public/`.
