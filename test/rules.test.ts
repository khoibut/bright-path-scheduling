import { describe, expect, it } from "vitest";
import {
  cutoffForDate,
  intervalsOverlap,
  isAfterCutoff,
  isMonday,
  parseCsv,
  parseTimeToMinutes,
} from "../src/rules";
import { DEFAULT_LESSONS_CSV, DEFAULT_TUTORS_CSV } from "../src/seed-data";

describe("scheduling rules", () => {
  it("treats intervals as half-open [start, end) so back-to-back lessons do not overlap", () => {
    // 09:00-10:00 and 10:00-11:00
    expect(intervalsOverlap(540, 60, 600, 60)).toBe(false);
    // 09:00-10:30 and 10:00-11:00
    expect(intervalsOverlap(540, 90, 600, 60)).toBe(true);
  });

  it("computes 16:00 day-before cut-off across month/day boundaries", () => {
    expect(cutoffForDate("2026-03-06")).toBe("2026-03-05T16:00:00+07:00");
    expect(cutoffForDate("2026-03-01")).toBe("2026-02-28T16:00:00+07:00");

    expect(isAfterCutoff("2026-03-05T15:59:59+07:00", "2026-03-06")).toBe(false);
    expect(isAfterCutoff("2026-03-05T16:00:00+07:00", "2026-03-06")).toBe(false);
    expect(isAfterCutoff("2026-03-05T16:00:01+07:00", "2026-03-06")).toBe(true);
  });

  it("detects Mondays and parses 24-hour times", () => {
    expect(isMonday("2026-03-09")).toBe(true);
    expect(isMonday("2026-03-05")).toBe(false);
    expect(parseTimeToMinutes("09:00")).toBe(540);
    expect(parseTimeToMinutes("20:30")).toBe(1230);
    expect(parseTimeToMinutes("25:00")).toBeNull();
  });

  it("parses bundled seed CSVs cleanly", () => {
    const tutors = parseCsv(DEFAULT_TUTORS_CSV);
    const lessons = parseCsv(DEFAULT_LESSONS_CSV);
    expect(tutors).toHaveLength(3);
    expect(lessons).toHaveLength(34);
  });
});
