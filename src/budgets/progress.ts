import type { BetStatus } from "../interface/http-api.generated.ts";
import { DAY, WEEK, type Seconds } from "../pools/types.ts";

// How far an epic is, against its bet. None of it holds anything.

export interface Course {
  readonly isActive: boolean;
  readonly createdAt: Seconds;
  /** The start of the first interval that counts for it, or `null` without one. */
  readonly firstUse: Seconds | null;
  readonly estimate: number | null;
  /** All that it ever used. */
  readonly spent: number;
  readonly spent7d: number;
  readonly tasksTotal: number | null;
  readonly tasksDone: number | null;
  /** In percent of `capacity`, which is `null` while nobody knows it. */
  readonly share: number;
  readonly capacity: number | null;
}
export interface Progress {
  readonly projected: number | null;
  readonly remaining: number | null;
  readonly etaDays: number | null;
  readonly etaNote: string | null;
  readonly betStatus: BetStatus;
}

export const COMPLETE = "Tasks complete — ready to close";
export const OVER = "Over bet — update estimate or tasks for ETA";

export function progressOf(course: Course, now: Seconds): Progress {
  const { estimate, spent } = course;
  const total = course.tasksTotal ?? 0;
  const done = Math.min(course.tasksDone ?? 0, total);
  const projected = done > 0 ? spent * (total / done) : null;
  const remaining = remainingOf(course, total, done, projected);
  const etaDays = etaOf(course, remaining, now);
  const isSpent = remaining === null && estimate !== null;
  return { projected, remaining, etaDays, etaNote: !course.isActive ? null : total > 0 && done === total ? COMPLETE : isSpent ? OVER : null, betStatus: betStatusOf(estimate, spent, projected) };
}

function remainingOf({ estimate, spent }: Course, total: number, done: number, projected: number | null): number | null {
  if (total > 0 && done === total) return 0;
  const ofBet = estimate === null ? 0 : Math.max(estimate - spent, 0);
  // Tasks that took nothing say nothing of those that are left.
  if (projected !== null && projected > 0) return Math.max(projected - spent, ofBet);
  return ofBet > 0 ? ofBet : null;
}

function etaOf({ isActive, createdAt, firstUse, spent7d, share, capacity }: Course, remaining: number | null, now: Seconds): number | null {
  if (!isActive || share <= 0 || capacity === null || capacity <= 0 || remaining === null) return null;
  if (remaining === 0) return 0;
  const weekly = (share / 100) * capacity;
  const days = Math.max((now - Math.min(createdAt, firstUse ?? createdAt)) / DAY, 0);
  const rate = days < 1 || spent7d <= 0 ? weekly : Math.min(Math.max(spent7d * (WEEK / DAY / Math.min(days, 7)), 0.25 * weekly), 1.5 * weekly);
  return Math.ceil((remaining / rate) * 7);
}

function betStatusOf(estimate: number | null, spent: number, projected: number | null): BetStatus {
  if (estimate === null) return null;
  if (spent > estimate || (projected !== null && projected > 1.15 * estimate)) return "over";
  return spent >= 0.85 * estimate || (projected !== null && projected >= 0.95 * estimate) ? "approaching" : "on-track";
}
