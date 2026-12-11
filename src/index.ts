import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ScheduleDO } from "./schedule-do";
import { DEFAULT_LESSONS_CSV, DEFAULT_TUTORS_CSV } from "./seed-data";
import type {
  CancelLessonInput,
  CreateLessonInput,
  DayScheduleResponse,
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
  c: Context<{ Bindings: Env }>,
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

async function parseJsonObject<T extends object>(
  c: Context<{ Bindings: Env }>,
  allowEmpty = false
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return {
      ok: false,
      response: c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400),
    };
  }
  if (!text.trim()) {
    if (allowEmpty) return { ok: true, value: {} as T };
    return {
      ok: false,
      response: c.json({ error: true, code: "INVALID_JSON", message: "JSON object body is required." }, 400),
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        response: c.json({ error: true, code: "INVALID_JSON", message: "JSON body must be an object." }, 400),
      };
    }
    return { ok: true, value: parsed as T };
  } catch {
    return {
      ok: false,
      response: c.json({ error: true, code: "INVALID_JSON", message: "Invalid JSON body." }, 400),
    };
  }
}

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      message: "unhandled error",
      method: c.req.method,
      path: c.req.path,
      error: err instanceof Error ? err.message : String(err),
    })
  );
  return c.json({ error: true, code: "INTERNAL_ERROR", message: "Unexpected server error." }, 500);
});

app.get("/", async (c) => {
  const date = c.req.query("date");
  const tutor = c.req.query("tutor") || c.req.query("tutor_id");
  const result = (await getStub(c.env).getSchedule(date, tutor)) as RpcResult<DayScheduleResponse>;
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
  const parsed = await parseJsonObject<CreateLessonInput>(c);
  if (!parsed.ok) return parsed.response;
  const result = await getStub(c.env).createLesson(parsed.value);
  return jsonResult(c, result, 201);
});

app.patch("/api/lessons/:lessonId", async (c) => {
  const parsed = await parseJsonObject<MoveLessonInput>(c);
  if (!parsed.ok) return parsed.response;
  const result = await getStub(c.env).moveLesson(c.req.param("lessonId"), parsed.value);
  return jsonResult(c, result);
});

app.post("/api/lessons/:lessonId/cancel", async (c) => {
  const parsed = await parseJsonObject<CancelLessonInput>(c, true);
  if (!parsed.ok) return parsed.response;
  const result = await getStub(c.env).cancelLesson(c.req.param("lessonId"), parsed.value);
  return jsonResult(c, result);
});

app.post("/api/lessons/:lessonId/no-show", async (c) => {
  const parsed = await parseJsonObject<NoShowInput>(c, true);
  if (!parsed.ok) return parsed.response;
  const result = await getStub(c.env).markNoShow(c.req.param("lessonId"), parsed.value);
  return jsonResult(c, result);
});

app.post("/api/seed", async (c) => {
  const parsed = await parseJsonObject<{ tutorsCsv?: string; lessonsCsv?: string }>(c, true);
  if (!parsed.ok) return parsed.response;
  const tutorsCsv = parsed.value.tutorsCsv || DEFAULT_TUTORS_CSV;
  const lessonsCsv = parsed.value.lessonsCsv || DEFAULT_LESSONS_CSV;
  const result = await getStub(c.env).seedFromCsv(tutorsCsv, lessonsCsv);
  return jsonResult(c, result);
});

export default app;
