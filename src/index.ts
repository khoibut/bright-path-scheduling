import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ScheduleDO } from "./schedule-do";
import { DEFAULT_LESSONS_CSV, DEFAULT_TUTORS_CSV } from "./seed-data";
import type {
  CancelLessonInput,
  CreateLessonInput,
  MoveLessonInput,
  NoShowInput,
  RpcResult,
} from "./types";
import { SchedulePage } from "./view";

export { ScheduleDO };

const app = new Hono<{ Bindings: Env }>();

function getStub(env: Env) {
  return env.SCHEDULE_DO.getByName("bright-path");
}

function jsonResult<T>(
  c: { json: (data: unknown, status?: ContentfulStatusCode) => Response },
  result: RpcResult<T>,
  successStatus: ContentfulStatusCode = 200
): Response {
  if (!result.ok) {
    return c.json(
      {
        error: true,
        code: result.code,
        message: result.message,
        ...(result.details !== undefined ? { details: result.details } : {}),
      },
      result.status
    );
  }
  return c.json(result.data, successStatus);
}

app.get("/", async (c) => {
  const date = c.req.query("date");
  const tutor = c.req.query("tutor") || c.req.query("tutor_id");
  const result = (await getStub(c.env).getSchedule(date, tutor)) as import("./types").RpcResult<
    import("./types").DayScheduleResponse
  >;
  if (!result.ok) {
    return c.text(`${result.code}: ${result.message}`, result.status);
  }
  return c.html(SchedulePage({ schedule: result.data }));
});

app.get("/api/schedule", async (c) => {
  const date = c.req.query("date");
  const tutorId = c.req.query("tutor_id") || c.req.query("tutor");
  const result = await getStub(c.env).getSchedule(date, tutorId);
  return jsonResult(c, result);
});

app.post("/api/lessons", async (c) => {
  let body: CreateLessonInput;
  try {
    body = await c.req.json<CreateLessonInput>();
  } catch {
    return c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400);
  }
  const result = await getStub(c.env).createLesson(body);
  return jsonResult(c, result, 201);
});

app.patch("/api/lessons/:lessonId", async (c) => {
  let body: MoveLessonInput;
  try {
    body = await c.req.json<MoveLessonInput>();
  } catch {
    return c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400);
  }
  const result = await getStub(c.env).moveLesson(c.req.param("lessonId"), body);
  return jsonResult(c, result);
});

app.post("/api/lessons/:lessonId/cancel", async (c) => {
  let body: CancelLessonInput = {};
  try {
    const text = await c.req.text();
    if (text.trim()) body = JSON.parse(text) as CancelLessonInput;
  } catch {
    return c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400);
  }
  const result = await getStub(c.env).cancelLesson(c.req.param("lessonId"), body);
  return jsonResult(c, result);
});

app.post("/api/lessons/:lessonId/no-show", async (c) => {
  let body: NoShowInput = {};
  try {
    const text = await c.req.text();
    if (text.trim()) body = JSON.parse(text) as NoShowInput;
  } catch {
    return c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400);
  }
  const result = await getStub(c.env).markNoShow(c.req.param("lessonId"), body);
  return jsonResult(c, result);
});

app.post("/api/seed", async (c) => {
  let tutorsCsv = DEFAULT_TUTORS_CSV;
  let lessonsCsv = DEFAULT_LESSONS_CSV;
  try {
    const text = await c.req.text();
    if (text.trim()) {
      const body = JSON.parse(text) as { tutorsCsv?: string; lessonsCsv?: string };
      if (body.tutorsCsv) tutorsCsv = body.tutorsCsv;
      if (body.lessonsCsv) lessonsCsv = body.lessonsCsv;
    }
  } catch {
    return c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400);
  }
  const result = await getStub(c.env).seedFromCsv(tutorsCsv, lessonsCsv);
  return jsonResult(c, result);
});

export default app;
