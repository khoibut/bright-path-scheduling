import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { DayScheduleResponse, SeedSummary } from "../src/types";

async function seed(): Promise<SeedSummary> {
  const res = await exports.default.fetch("http://example.com/api/seed", {
    method: "POST",
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SeedSummary;
}

async function getSchedule(date?: string, tutorId?: string): Promise<DayScheduleResponse> {
  const params = new URLSearchParams();
  if (date) params.set("date", date);
  if (tutorId) params.set("tutor_id", tutorId);
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await exports.default.fetch(`http://example.com/api/schedule${qs}`);
  expect(res.status).toBe(200);
  return (await res.json()) as DayScheduleResponse;
}

describe("Bright Path scheduling API & Durable Object", () => {
  beforeEach(async () => {
    await seed();
  });

  it("seeds 3 tutors, 33 sessions (grouping exam pair L009/L010), 34 bookings, and flags all 4 legacy conflict types", async () => {
    const summary = await seed();
    expect(summary.tutors_loaded).toBe(3);
    expect(summary.sessions_loaded).toBe(33);
    expect(summary.bookings_loaded).toBe(34);

    // L005 (2026-03-03 08:15) & L017 (2026-03-05 14:40) were cancelled after 16:00 the day prior
    expect(summary.post_cutoff_changes.map((c) => c.lesson_id).sort()).toEqual(["L005", "L017"]);

    const codes = summary.legacy_conflicts.map((c) => c.code);
    expect(codes).toContain("STUDENT_DOUBLE_BOOKED"); // L007 & L008
    expect(codes).toContain("TUTOR_DAILY_LIMIT_EXCEEDED"); // T1 on 2026-03-06 (7 sessions)
    expect(codes).toContain("CLOSED_MONDAY"); // L032 on 2026-03-09
    expect(codes).toContain("TUTOR_DOUBLE_BOOKED"); // L033 & L034
    expect(codes).not.toContain("ROOM_DOUBLE_BOOKED"); // L009/L010 grouped as exam pair
  });

  it("defaults GET /api/schedule to pinned today (2026-03-05) and renders Owner vs read-only Tutor HTML", async () => {
    const today = await getSchedule();
    expect(today.date).toBe("2026-03-05");
    expect(today.now).toBe("2026-03-05T17:00:00+07:00");
    expect(today.sessions).toHaveLength(5);
    expect(today.post_cutoff_changes.map((c) => c.lesson_id)).toEqual(["L017"]);

    const ownerHtmlRes = await exports.default.fetch("http://example.com/");
    expect(ownerHtmlRes.status).toBe(200);
    const ownerHtml = await ownerHtmlRes.text();
    expect(ownerHtml).toContain("Bright Path — Thu 5 Mar");
    expect(ownerHtml).toContain("Room 3");
    expect(ownerHtml).toContain("No-show");
    expect(ownerHtml).toContain("New Booking:");
    expect(ownerHtml).not.toContain("(L013)");

    const tutorHtmlRes = await exports.default.fetch("http://example.com/?date=2026-03-05&tutor=T3");
    expect(tutorHtmlRes.status).toBe(200);
    const tutorHtml = await tutorHtmlRes.text();
    expect(tutorHtml).toContain("Bright Path — Thu 5 Mar · Le Thu");
    expect(tutorHtml).not.toContain("New Booking:");

    const wedHtmlRes = await exports.default.fetch("http://example.com/?date=2026-03-04");
    expect(wedHtmlRes.status).toBe(200);
    const wedHtml = await wedHtmlRes.text();
    expect(wedHtml).toContain("Double-booked student:");
    expect(wedHtml).not.toContain("STUDENT_DOUBLE_BOOKED");
  });

  it("blocks student double-booking, tutor double-booking, room conflict, closed Mondays, and >6 tutor sessions/day", async () => {
    // 1. Closed Monday (2026-03-09)
    const monRes = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-09",
        start_time: "14:00",
        duration_min: 60,
        student: "Vu Ha My",
        tutor_id: "T2",
        room: "R4",
      }),
    });
    expect(monRes.status).toBe(400);
    expect(((await monRes.json()) as { code: string }).code).toBe("CLOSED_ON_MONDAY");

    // 2. Student double-booking on 2026-03-07 (Tran Bao Long is in L028 09:00-10:30)
    const stuRes = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "10:00",
        duration_min: 60,
        student: "Tran Bao Long",
        tutor_id: "T2",
        room: "R4",
      }),
    });
    expect(stuRes.status).toBe(409);
    expect(((await stuRes.json()) as { code: string }).code).toBe("STUDENT_CONFLICT");

    // 3. Tutor double-booking on 2026-03-07 (T3 is in L028 09:00-10:30)
    const tutRes = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "09:30",
        duration_min: 60,
        student: "Vu Ha My",
        tutor_id: "T3",
        room: "R4",
      }),
    });
    expect(tutRes.status).toBe(409);
    expect(((await tutRes.json()) as { code: string }).code).toBe("TUTOR_CONFLICT");

    // 4. Room conflict on 2026-03-07 (R3 is occupied 09:00-10:30)
    const roomRes = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "10:00",
        duration_min: 60,
        student: "Vu Ha My",
        tutor_id: "T1",
        room: "R3",
      }),
    });
    expect(roomRes.status).toBe(409);
    expect(((await roomRes.json()) as { code: string }).code).toBe("ROOM_CONFLICT");

    // 5. Tutor > 6 sessions/day on 2026-03-06 (T1 already has 7)
    const capRes = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-06",
        start_time: "10:00",
        duration_min: 60,
        student: "New Student",
        tutor_id: "T1",
        room: "R5",
      }),
    });
    expect(capRes.status).toBe(409);
    expect(((await capRes.json()) as { code: string }).code).toBe("TUTOR_DAILY_LIMIT_EXCEEDED");
  });

  it("supports 2-student exam pairs and blocks a 3rd student in the same slot", async () => {
    const first = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "13:00",
        duration_min: 60,
        student: "Student A",
        tutor_id: "T2",
        room: "R4",
        is_exam_pair: true,
        note: "exam pair - half price",
      }),
    });
    expect(first.status).toBe(201);

    const second = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "13:00",
        duration_min: 60,
        student: "Student B",
        tutor_id: "T2",
        room: "R4",
        is_exam_pair: true,
        note: "exam pair - half price",
      }),
    });
    expect(second.status).toBe(201);

    const third = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "13:00",
        duration_min: 60,
        student: "Student C",
        tutor_id: "T2",
        room: "R4",
        is_exam_pair: true,
      }),
    });
    expect(third.status).toBe(409);
    expect(((await third.json()) as { code: string }).code).toBe("EXAM_PAIR_FULL");
  });

  it("logs post-16:00 cancel and move cleanly, frees cancelled slots, and keeps no_show slots blocked", async () => {
    // At pinned now (2026-03-05 17:00), 2026-03-06 is AFTER its 16:00 cut-off.
    // Cancel L018 (2026-03-06 09:00 T1 R1 Vu Ha My)
    const cancelRes = await exports.default.fetch("http://example.com/api/lessons/L018/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "family cancelled evening before" }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelData = (await cancelRes.json()) as {
      session_freed: boolean;
      post_cutoff_logged: boolean;
    };
    expect(cancelData.session_freed).toBe(true);
    expect(cancelData.post_cutoff_logged).toBe(true);

    // Move L019 (2026-03-06 09:00 T2 R2 Le Minh Chau) to Saturday 2026-03-07 13:00 R5
    const moveRes = await exports.default.fetch("http://example.com/api/lessons/L019", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "13:00",
        room: "R5",
        note: "moved by family",
      }),
    });
    expect(moveRes.status).toBe(200);
    const moveData = (await moveRes.json()) as { post_cutoff_logged: boolean };
    expect(moveData.post_cutoff_logged).toBe(true);

    // Friday schedule still surfaces both post-16:00 changes (cancelled L018 & moved-out L019)
    const fri = await getSchedule("2026-03-06");
    expect(fri.post_cutoff_changes.map((c) => `${c.lesson_id}:${c.change_type}`)).toEqual([
      "L019:moved",
      "L018:cancelled",
    ]);

    // Meanwhile, L015 (2026-03-05 13:00 T2 R2) is a no_show, so its room/slot stays blocked
    const rebookNoShow = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-05",
        start_time: "13:00",
        duration_min: 60,
        student: "Vu Ha My",
        tutor_id: "T3",
        room: "R2",
      }),
    });
    expect(rebookNoShow.status).toBe(409);
    expect(((await rebookNoShow.json()) as { code: string }).code).toBe("ROOM_CONFLICT");

    // Pre-cut-off booking on Saturday 2026-03-07 does NOT log a post-cut-off change
    const satBook = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-07",
        start_time: "16:30",
        duration_min: 60,
        student: "Vu Ha My",
        tutor_id: "T2",
        room: "R4",
      }),
    });
    expect(satBook.status).toBe(201);
    expect(((await satBook.json()) as { post_cutoff_logged: boolean }).post_cutoff_logged).toBe(
      false
    );
  });

  it("does not expose DELETE /api/lessons/:lessonId (404, booking remains intact)", async () => {
    const res = await exports.default.fetch("http://example.com/api/lessons/L001", {
      method: "DELETE",
    });
    expect(res.status).toBe(404);
    const tue = await getSchedule("2026-03-03");
    expect(tue.sessions.some((s) => s.bookings.some((b) => b.lesson_id === "L001"))).toBe(true);
  });

  it("rejects non-object JSON bodies with 400 and skips move audit on note-only PATCH", async () => {
    for (const payload of ["null", "[]"]) {
      const res = await exports.default.fetch("http://example.com/api/lessons", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("INVALID_JSON");
    }

    const patchRes = await exports.default.fetch("http://example.com/api/lessons/L019", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "confirmed by phone" }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { post_cutoff_logged: boolean }).post_cutoff_logged).toBe(
      false
    );
    const fri = await getSchedule("2026-03-06");
    expect(fri.post_cutoff_changes).toHaveLength(0);

    const emptyTimeRes = await exports.default.fetch("http://example.com/api/lessons/L019", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start_time: "" }),
    });
    expect(emptyTimeRes.status).toBe(400);
    expect(((await emptyTimeRes.json()) as { code: string }).code).toBe("INVALID_TIME");
  });

  it("marks a booked lesson as no_show via API, keeps slot blocked, logs post-cut-off change, and blocks further transitions", async () => {
    const res = await exports.default.fetch("http://example.com/api/lessons/L020/no-show", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "student did not arrive" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      lesson: { status: string };
      session_freed: boolean;
      post_cutoff_logged: boolean;
    };
    expect(body.lesson.status).toBe("no_show");
    expect(body.session_freed).toBe(false);
    expect(body.post_cutoff_logged).toBe(true);

    const fri = await getSchedule("2026-03-06");
    expect(fri.post_cutoff_changes.some((c) => c.lesson_id === "L020" && c.change_type === "no_show")).toBe(true);

    const rebookRes = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-06",
        start_time: "10:30",
        duration_min: 60,
        student: "Vu Ha My",
        tutor_id: "T2",
        room: "R3",
      }),
    });
    expect(rebookRes.status).toBe(409);
    expect(((await rebookRes.json()) as { code: string }).code).toBe("ROOM_CONFLICT");

    const cancelAfterRes = await exports.default.fetch("http://example.com/api/lessons/L020/cancel", {
      method: "POST",
    });
    expect(cancelAfterRes.status).toBe(409);
    expect(((await cancelAfterRes.json()) as { code: string }).code).toBe("INVALID_STATUS_TRANSITION");
  });

  it("keeps an exam-pair session active until all students cancel, then frees the slot", async () => {
    // L009 and L010 share 2026-03-04 11:00 (90m) T1 R1 as an exam pair
    const cancelFirst = await exports.default.fetch("http://example.com/api/lessons/L009/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "one student sick" }),
    });
    expect(cancelFirst.status).toBe(200);
    expect(((await cancelFirst.json()) as { session_freed: boolean }).session_freed).toBe(false);

    // Room R1 is still held for L010, so a regular 1-to-1 booking is rejected
    const blocked = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-04",
        start_time: "11:00",
        duration_min: 60,
        student: "Do Van Kien",
        tutor_id: "T2",
        room: "R1",
      }),
    });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { code: string }).code).toBe("ROOM_CONFLICT");

    // Cancelling the second student frees the session
    const cancelSecond = await exports.default.fetch("http://example.com/api/lessons/L010/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "second student also cancelled" }),
    });
    expect(cancelSecond.status).toBe(200);
    expect(((await cancelSecond.json()) as { session_freed: boolean }).session_freed).toBe(true);

    // Slot is now free for a new 1-to-1 booking
    const rebooked = await exports.default.fetch("http://example.com/api/lessons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: "2026-03-04",
        start_time: "11:00",
        duration_min: 60,
        student: "Do Van Kien",
        tutor_id: "T1",
        room: "R1",
      }),
    });
    expect(rebooked.status).toBe(201);
  });
});
