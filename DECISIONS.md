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
