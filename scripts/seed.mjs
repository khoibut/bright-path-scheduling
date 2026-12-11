import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const baseUrl = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const tutorsCsv = readFileSync(resolve("tutors.csv"), "utf8");
const lessonsCsv = readFileSync(resolve("lessons_export.csv"), "utf8");

const res = await fetch(`${baseUrl}/api/seed`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tutorsCsv, lessonsCsv }),
});

const data = await res.json();
if (!res.ok) {
  console.error("Seed failed:", res.status, data);
  process.exit(1);
}

console.log(`Seeded ${baseUrl}:`);
console.log(
  `  tutors=${data.tutors_loaded}, sessions=${data.sessions_loaded}, bookings=${data.bookings_loaded}`
);
console.log(`  post-16:00 seed changes: ${data.post_cutoff_changes.length}`);
for (const c of data.post_cutoff_changes) {
  console.log(`    - ${c.lesson_id} (${c.affected_date} ${c.tutor_id}): ${c.change_type} @ ${c.changed_at} [${c.reason}]`);
}
console.log(`  legacy conflicts detected: ${data.legacy_conflicts.length}`);
for (const c of data.legacy_conflicts) {
  console.log(`    - [${c.code}] ${c.date} (${c.lesson_ids.join(", ")}): ${c.message}`);
}
