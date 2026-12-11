/**
 * What a background task's terminal notification says to a reader.
 *
 * The frame is the daemon's own task record. The transcript used to show it as
 * "Unrecognized message" because nobody claimed the tag; the domain belongs
 * here, so the words do too.
 */

export type TaskOutcome = "completed" | "failed" | "killed" | "interrupted" | "running" | "unknown";

export interface TaskNotice {
  name: string;
  outcome: TaskOutcome;
  detail: string | undefined;
}

const OUTCOMES: Record<string, TaskOutcome> = {
  completed: "completed",
  failed: "failed",
  killed: "killed",
  interrupted: "interrupted",
  running: "running",
};

function readString(payload: unknown, key: string): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const value: unknown = Reflect.get(payload, key);
  return typeof value === "string" && value !== "" ? value : undefined;
}

function readNumber(payload: unknown, key: string): number | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const value: unknown = Reflect.get(payload, key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function taskNotice(payload: unknown): TaskNotice {
  const name = readString(payload, "name") ?? readString(payload, "id") ?? "Background task";
  // A task that stopped without a result (its pi process or the machine stopped first) says so, whatever status the tool settled it with.
  const outcome = readString(payload, "endReason") === "interrupted" ? "interrupted" : OUTCOMES[readString(payload, "status") ?? ""] ?? "unknown";
  return { name, outcome, detail: noticeDetail(outcome, readNumber(payload, "exitCode"), readString(payload, "signal")) };
}

/** Every task one notice announces: a takeover after a restart settles several at once and lists them in `tasks`. */
export function taskNotices(payload: unknown): TaskNotice[] {
  const tasks: unknown = typeof payload === "object" && payload !== null ? Reflect.get(payload, "tasks") : undefined;
  return Array.isArray(tasks) && tasks.length > 0 ? tasks.map(taskNotice) : [taskNotice(payload)];
}

function noticeDetail(outcome: TaskOutcome, exitCode: number | undefined, signal: string | undefined): string | undefined {
  if (outcome === "running") return undefined;
  if (exitCode === undefined) return signal ?? (outcome === "unknown" ? "no status reported" : undefined);
  return `exit ${String(exitCode)}`;
}

export function noticeLabel(notice: TaskNotice): string {
  const state = notice.outcome === "unknown" ? "reported" : notice.outcome === "running" ? "still running" : notice.outcome;
  return notice.detail === undefined ? `${notice.name} ${state}` : `${notice.name} ${state} · ${notice.detail}`;
}
