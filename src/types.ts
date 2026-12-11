export type RoomId = "R1" | "R2" | "R3" | "R4" | "R5" | "R6";
export type DurationMin = 60 | 90;
export type BookingStatus = "booked" | "cancelled" | "no_show";
export type ChangeType = "added" | "moved" | "cancelled" | "no_show";

export interface Tutor {
  tutor_id: string;
  tutor_name: string;
  subject: string;
  phone: string;
}

export interface TutorLoad extends Tutor {
  active_sessions: number;
  max_sessions: number;
  over_limit: boolean;
}

export interface BookingView {
  lesson_id: string;
  session_id: string;
  student: string;
  status: BookingStatus;
  cancelled_at: string | null;
  note: string;
  created_at: string;
  updated_at: string;
}

export interface SessionView {
  session_id: string;
  date: string;
  start_time: string;
  end_time: string;
  start_min: number;
  duration_min: DurationMin;
  tutor_id: string;
  tutor_name: string;
  room: RoomId;
  is_exam_pair: boolean;
  is_active: boolean;
  is_legacy_seed: boolean;
  bookings: BookingView[];
}

export interface ScheduleChange {
  change_id: number;
  lesson_id: string;
  affected_date: string;
  tutor_id: string;
  tutor_name: string;
  change_type: ChangeType;
  before_json: string | null;
  after_json: string | null;
  reason: string;
  changed_at: string;
}

export type LegacyConflictCode =
  | "STUDENT_DOUBLE_BOOKED"
  | "TUTOR_DOUBLE_BOOKED"
  | "ROOM_DOUBLE_BOOKED"
  | "TUTOR_DAILY_LIMIT_EXCEEDED"
  | "CLOSED_MONDAY";

export interface LegacyConflict {
  code: LegacyConflictCode;
  date: string;
  message: string;
  lesson_ids: string[];
}

export interface DayScheduleResponse {
  date: string;
  weekday: string;
  is_closed_day: boolean;
  now: string;
  cutoff_at: string;
  is_post_cutoff: boolean;
  tutor_filter: string | null;
  tutors: TutorLoad[];
  sessions: SessionView[];
  post_cutoff_changes: ScheduleChange[];
  legacy_conflicts: LegacyConflict[];
}

export interface CreateLessonInput {
  date: string;
  start_time: string;
  duration_min: number;
  student: string;
  tutor_id: string;
  room: string;
  is_exam_pair?: boolean;
  note?: string;
}

export interface MoveLessonInput {
  date?: string;
  start_time?: string;
  duration_min?: number;
  tutor_id?: string;
  room?: string;
  is_exam_pair?: boolean;
  note?: string;
}

export interface CancelLessonInput {
  reason?: string;
}

export interface NoShowInput {
  note?: string;
}

export interface SeedSummary {
  tutors_loaded: number;
  sessions_loaded: number;
  bookings_loaded: number;
  post_cutoff_changes: ScheduleChange[];
  legacy_conflicts: LegacyConflict[];
}

export type RpcErrorStatus = 400 | 404 | 409;

export type RpcResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: RpcErrorStatus;
      code: string;
      message: string;
      details?: unknown;
    };
