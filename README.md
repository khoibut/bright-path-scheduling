# Bright Path Learning Centre — Scheduling & Conflict Detection

A minimal **Conflict-Safe Daily Schedule & Post-16:00 Change Manager** built for Bright Path Learning Centre on **Cloudflare Workers + Hono + SQLite-backed Durable Objects** (`ScheduleDO`).

See [DECISIONS.md](./DECISIONS.md) for the full problem analysis, single-feature prioritisation, data model, DB-vs-code rule split, and API rationale.

## Live Demo

- **Owner / Front-desk view:** https://bright-path-scheduling.khoibut09.workers.dev/
- **Tutor read-only view (`Ngoc Anh`):** https://bright-path-scheduling.khoibut09.workers.dev/?tutor=T1
- **JSON Schedule API:** https://bright-path-scheduling.khoibut09.workers.dev/api/schedule

## Architecture

```mermaid
flowchart LR
  Owner["Owner / Desk (GET /)"] --> Worker["Hono Worker (/api/* & /)"]
  Tutor["Tutor Phone (GET /?tutor=T1)"] --> Worker
  CLI["CLI / API (curl, seed.mjs)"] --> Worker
  Worker --> DO["ScheduleDO (Single-Centre SQLite)"]
  DO --> Tx{"transactionSync() Rule Checks"}
  Tx -- "Conflict / Rule Breach" --> Err["400 / 409 Structured Error"]
  Tx -- "Valid Write" --> DB[("SQLite: tutors, sessions, bookings")]
  DB --> Cutoff{"now > 16:00 Day-Before?"}
  Cutoff -- "Yes" --> Log[("Append schedule_changes")]
  Cutoff -- "No" --> Done["200 / 201 OK"]
  Log --> Done
```

## Pinned Clock

All local runs and tests pin "now" to **`2026-03-05T17:00:00+07:00`** (via `PINNED_NOW` in [wrangler.jsonc](./wrangler.jsonc)) inside the `2026-03-03`–`2026-03-10` export week:
- **Today (`2026-03-05`)** shows active lessons, a `no_show` (`L015`), and a post-cut-off cancellation (`L017`).
- **Tomorrow (`2026-03-06`)** is already past its `16:00` cut-off, so edits immediately record post-cut-off changes.

## Quick Start (Local)

```bash
npm install
npm run dev
```

Open in a browser:
- **Owner / Front-desk view (today, zero-scroll + actions):** `http://127.0.0.1:8787/`
- **Tutor read-only view:** `http://127.0.0.1:8787/?tutor=T1`

> Note: `ScheduleDO` automatically seeds itself from the bundled CSV data on first boot. To re-seed explicitly from [tutors.csv](./tutors.csv) and [lessons_export.csv](./lessons_export.csv) while `npm run dev` is running:

```bash
npm run seed
```

## Run Tests & Typecheck

Runs 13 unit and `workerd` Durable Object integration tests plus strict TypeScript checks:

```bash
npm test
npm run typecheck
```

## Project Structure

- `src/index.ts` — Hono HTTP routes and structured error handler
- `src/schedule-do.ts` — `ScheduleDO` SQLite Durable Object (`transactionSync()` writes)
- `src/queries.ts` — SQLite read queries, row mappers, and audit snapshots
- `src/seed.ts` & `src/seed-data.ts` — CSV seed loader and bundled export data
- `src/rules.ts` & `src/schema.ts` — Pure scheduling rules, 16:00 cut-off math, and SQLite DDL
- `src/view.tsx`, `public/app.js`, `public/styles.css` — Thin Owner/Tutor HTML view + static assets
- `scripts/seed.mjs` — Zero-dependency CLI seeder
- `test/` — Unit and `workerd` Durable Object integration tests

## API Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | Owner/Front-desk daily view (`/?tutor=T1` for read-only tutor view) |
| `GET /api/schedule?date=YYYY-MM-DD&tutor_id=T1` | Daily schedule, tutor loads, post-16:00 changes, and legacy conflicts |
| `POST /api/lessons` | Create a 1-to-1 or `is_exam_pair` booking (conflict-checked) |
| `PATCH /api/lessons/:lessonId` | Move/reschedule a `booked` lesson (logs post-16:00 change) |
| `POST /api/lessons/:lessonId/cancel` | Cancel a booking, free slot/room if empty, and log post-16:00 change |
| `POST /api/lessons/:lessonId/no-show` | Mark `no_show` (keeps room and tutor slot held) |
| `POST /api/seed` | Reload DB from [tutors.csv](./tutors.csv) and [lessons_export.csv](./lessons_export.csv) |

*(Note: `DELETE /api/lessons/:lessonId` is intentionally omitted so post-16:00 schedule changes are never silently erased.)*

## Observed Output

### 1. `npm run seed`
```text
Seeded http://127.0.0.1:8787:
  tutors=3, sessions=33, bookings=34
  post-16:00 seed changes: 2
    - L017 (2026-03-05 T3): cancelled @ 2026-03-05T14:40:00+07:00 [tutor sick]
    - L005 (2026-03-03 T2): cancelled @ 2026-03-03T08:15:00+07:00 [family cancelled]
  legacy conflicts detected: 4
    - [CLOSED_MONDAY] 2026-03-09 (L032): Booked on closed Monday (2026-03-09 10:00, T3 in R3)
    - [TUTOR_DAILY_LIMIT_EXCEEDED] 2026-03-06 (L018, L021, L022, L024, L025, L026, L027): Tutor Ngoc Anh (T1) has 7 active sessions on 2026-03-06 (max 6)
    - [TUTOR_DOUBLE_BOOKED] 2026-03-10 (L033, L034): Tutor Ngoc Anh (T1) double-booked on 2026-03-10 (09:00 in R1 vs 09:00 in R2)
    - [STUDENT_DOUBLE_BOOKED] 2026-03-04 (L008, L007): Student Le Minh Chau double-booked on 2026-03-04 (09:00 T2/R2 vs 09:00 T3/R3)
```

Notice that `L009` and `L010` (`2026-03-04 11:00`, `T1`, `R1`, `exam pair - half price`) are grouped into **1 teaching session** (`33` sessions for `34` bookings) and are **not** flagged as a conflict.

### 2. Example API Calls (`curl`)

**Inspect pinned today (`2026-03-05`):**
```bash
curl -s http://127.0.0.1:8787/api/schedule
```
Observed summary: `date: "2026-03-05"`, `sessions: 5`, `post_cutoff_changes: 1` (`L017`), tutor loads `T1: 2/6`, `T2: 1/6`, `T3: 1/6`.

**Attempt a student double-booking (blocked with `409 STUDENT_CONFLICT`):**
```bash
curl -i -X POST http://127.0.0.1:8787/api/lessons \
  -H "Content-Type: application/json" \
  -d '{"date":"2026-03-07","start_time":"10:00","duration_min":60,"student":"Tran Bao Long","tutor_id":"T2","room":"R4"}'
```
Observed response (`HTTP 409`):
```json
{"error":true,"code":"STUDENT_CONFLICT","message":"Student \"Tran Bao Long\" is already booked on 2026-03-07 at 09:00–10:30 (T3, R3)."}
```

**Cancel a lesson after the 16:00 cut-off (`L018` on `2026-03-06`):**
```bash
curl -i -X POST http://127.0.0.1:8787/api/lessons/L018/cancel \
  -H "Content-Type: application/json" \
  -d '{"reason":"family cancelled evening before"}'
```
Observed response (`HTTP 200`):
```json
{"lesson":{"lesson_id":"L018","session_id":"S-L018","student":"Vu Ha My","status":"cancelled","cancelled_at":"2026-03-05T17:00:00+07:00","note":"family cancelled evening before","created_at":"2026-03-06T00:00:00+07:00","updated_at":"2026-03-05T17:00:00+07:00"},"session_freed":true,"post_cutoff_logged":true}
```

## Deploy to Cloudflare Workers

```bash
npx wrangler login
npm run deploy
BASE_URL=https://bright-path-scheduling.khoibut09.workers.dev npm run seed
```
