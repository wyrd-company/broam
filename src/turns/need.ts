import { NEARLY } from "../budgets/payments.ts";
import { tenth } from "../budgets/tenths.ts";
import { WEEKS_BEFORE } from "../budgets/waiting.ts";
import type { AskOffer, BudgetId, Need, NeedStated, OverrideOffer, WorkType } from "../interface/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { Pool, WhoseOf } from "../pools/pools.ts";
import { DAY, INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import type { PaidBack, StoredNeed, WorkspaceRemoval } from "../store/store.ts";
import { removalOf } from "../allowances/overrides.ts";
import { time } from "../api/words.ts";

/** Hard limits on untrusted text coming back from a coding agent. */
const MAX_RAW_CHARS = 2000;
const MAX_WHAT_CHARS = 200;
const MAX_REQUESTS = 1000;
const MAX_TASKS_PER_TYPE = 100;
const MAX_TASK_GROUPS = 10;
const ENOUGH_FINISHED = 5;

const RESERVED_TASK_WORDS = new Set(["request", "requests", "step", "steps", "turn", "turns", "call", "calls", "model", "models"]);

/** What Broam sends into a held thread to ask the agent what its last request will take. */
export const ASK_MESSAGE = "Before doing what you were last asked, say only what it will take.";
/** What Broam sends after a question once the budget opens without an override. */
export const AFTER_ASK_CARRY_ON = "This thread had to wait for its budget, and that is open now. First do what you were asked before estimating.";
/** What Broam sends after a question once a person grants an override. Its hook brings the amount. */
export const OVERRIDE_AFTER_ASK_CARRY_ON = "This thread had to wait for its budget, and a person lets it go on. First do what you were asked before estimating.";
/** Reason given to Claude Code and Codex's Stop hook so the coding agent makes one more request that Xolotl refuses. */
export const ASK_END_REASON = "Waiting for the budget.";

/** The IDs of Broam's question message for a held thread. Derived from the press and held run so retries send one command. */
export const idsOfNeed = (pressId: string, run: string): { readonly command: string; readonly message: string } => {
  const base = `broam:need:${pressId}:${run}`;
  return { command: base, message: `${base}:message` };
};

/** Parses Broam's question message ID back into its press ID and held run, or `null` for any other message. */
export function needIdsFromMessage(message: string): { readonly pressId: string; readonly heldRun: string } | null {
  const match = /^broam:need:([^:]+):(.+):message$/u.exec(message);
  return match === null ? null : { pressId: match[1]!, heldRun: match[2]! };
}

/** What the hook adds to the prompt of the single turn that estimates what a message will take. */
export function askNote(startedThreads: number, workTypes: readonly string[] = []): string {
  if (startedThreads > 0) {
    const known = workTypes.length === 0 ? "" : ` Known work types: ${workTypes.join(", ")}.`;
    return `This thread has to wait for its budget. Do nothing yet and use no tools. Answer once in one short line with the remaining tasks of each work type and what they are for, in this form: <low>-<high> <work-type>, ...: <what> (for example: 2-3 building, 1-2 review: finish the remaining tasks).${known}`;
  }
  return "This thread has to wait for its budget. Do nothing yet and use no tools. Answer once in one short line with the low and high number of model requests this message will take and what they are for, in this form: <low>-<high> requests: <what> (for example: 4-8 requests: update the handler and run tests).";
}

export interface ParsedTaskNeed {
  readonly type: WorkType;
  readonly low: number;
  readonly high: number;
}

export type ParsedNeed =
  | { readonly kind: "requests"; readonly low: number; readonly high: number; readonly what: string }
  | { readonly kind: "tasks"; readonly tasks: readonly ParsedTaskNeed[]; readonly what: string }
  | { readonly kind: "none" };

/** Cleans untrusted text into a single bounded plain-text line with control characters removed. */
function cleanLine(raw: string, maxLength: number): string {
  const cleaned = raw.slice(0, MAX_RAW_CHARS).replace(/[\u0000-\u001F\u007F]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

const parsePositiveInt = (raw: string, max: number): number | null => {
  if (!/^\d{1,4}$/u.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
};

/** Parses untrusted assistant output at the boundary into a bounded structured estimate or `{ kind: "none" }`. */
export function parseNeedAnswer(raw: string | null | undefined, mode: "requests" | "tasks"): ParsedNeed {
  if (typeof raw !== "string") return { kind: "none" };
  const bounded = raw.slice(0, MAX_RAW_CHARS);
  const firstLine = bounded
    .split(/\r?\n/u)
    .map((line) => line.replace(/[\u0000-\u001F\u007F]+/gu, " ").replace(/\s+/gu, " ").trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return { kind: "none" };

  if (mode === "tasks") {
    const colon = firstLine.indexOf(":");
    const head = (colon === -1 ? firstLine : firstLine.slice(0, colon)).trim();
    const what = colon === -1 ? "" : cleanLine(firstLine.slice(colon + 1), MAX_WHAT_CHARS);
    const parts = head.split(/\s*,\s*|\s+and\s+/iu).map((one) => one.trim()).filter(Boolean);
    const tasks: ParsedTaskNeed[] = [];
    if (parts.length > 0 && parts.length <= MAX_TASK_GROUPS) {
      let valid = true;
      for (const part of parts) {
        const match = /^(\d{1,3})(?:\s*(?:-|–|—|to)\s*(\d{1,3}))?\s+([a-z][a-z0-9_-]{0,40})(?:\s+tasks?)?$/iu.exec(part);
        if (match === null) {
          valid = false;
          break;
        }
        const low = parsePositiveInt(match[1]!, MAX_TASKS_PER_TYPE);
        const high = match[2] === undefined ? low : parsePositiveInt(match[2], MAX_TASKS_PER_TYPE);
        const type = match[3]!.toLowerCase();
        if (low === null || high === null || low > high || RESERVED_TASK_WORDS.has(type)) {
          valid = false;
          break;
        }
        tasks.push({ type, low, high });
      }
      if (valid && tasks.length > 0) return { kind: "tasks", tasks, what };
    }
  }

  const reqMatch = /^.*?(?<![0-9.-])(\d{1,4})(?:\s*(?:-|–|—|to)\s*(\d{1,4}))?\s*(?:model\s+)?(?:requests?|steps?|turns?)\b(?:\s*[:—–-]\s*(.*))?$/iu.exec(firstLine);
  if (reqMatch === null) return { kind: "none" };
  const low = parsePositiveInt(reqMatch[1]!, MAX_REQUESTS);
  const high = reqMatch[2] === undefined ? low : parsePositiveInt(reqMatch[2], MAX_REQUESTS);
  if (low === null || high === null || low > high) return { kind: "none" };
  const what = cleanLine(reqMatch[3] ?? "", MAX_WHAT_CHARS);
  return { kind: "requests", low, high, what };
}

/** Validates a persisted JSON answer safely so corrupt data falls back to `{ kind: "none" }`. */
export function parseStoredNeedAnswer(json: string | null): ParsedNeed | null {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (value["kind"] === "none") return { kind: "none" };
    if (value["kind"] === "requests") {
      const { low, high, what } = value;
      if (typeof low === "number" && typeof high === "number" && Number.isInteger(low) && Number.isInteger(high) && low >= 1 && low <= high && high <= MAX_REQUESTS && typeof what === "string") {
        return { kind: "requests", low, high, what: cleanLine(what, MAX_WHAT_CHARS) };
      }
    }
    if (value["kind"] === "tasks" && Array.isArray(value["tasks"]) && typeof value["what"] === "string") {
      const tasks: ParsedTaskNeed[] = [];
      for (const one of value["tasks"].slice(0, MAX_TASK_GROUPS)) {
        const entry = one as Record<string, unknown>;
        if (typeof entry["type"] === "string" && typeof entry["low"] === "number" && typeof entry["high"] === "number" && Number.isInteger(entry["low"]) && Number.isInteger(entry["high"]) && entry["low"] >= 1 && entry["low"] <= entry["high"] && entry["high"] <= MAX_TASKS_PER_TYPE) {
          tasks.push({ type: entry["type"], low: entry["low"], high: entry["high"] });
        } else return { kind: "none" };
      }
      if (tasks.length > 0) return { kind: "tasks", tasks, what: cleanLine(value["what"], MAX_WHAT_CHARS) };
    }
  } catch {
    return { kind: "none" };
  }
  return { kind: "none" };
}

/** Weighted median of `(value, weight)` pairs, with `weight > 0`. */
function weightedMedian(samples: readonly { readonly value: number; readonly weight: number }[]): number | null {
  const positive = samples.filter(({ value, weight }) => Number.isFinite(value) && value > 0 && weight > 0).toSorted((a, b) => a.value - b.value);
  if (positive.length === 0) return null;
  const total = positive.reduce((sum, { weight }) => sum + weight, 0);
  const half = total / 2;
  let seen = 0;
  for (let i = 0; i < positive.length; i++) {
    seen += positive[i]!.weight;
    if (seen > half) return positive[i]!.value;
    if (seen === half && i + 1 < positive.length) return (positive[i]!.value + positive[i + 1]!.value) / 2;
  }
  return positive.at(-1)!.value;
}

/** Linear-interpolated quantile `p` in `[0, 1]` of a non-empty ascending array. */
function quantile(sorted: readonly number[], p: number): number {
  const pos = p * (sorted.length - 1);
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  return lower === upper ? sorted[lower]! : sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (pos - lower);
}

/** One measured pool's request-price sample for a thread, derived from its recorded charges or usage. */
export interface RequestSample {
  readonly work: number;
  readonly requests: number;
}

/** Computes a thread's median percent per request on one weekly pool from its own charges and optional historical samples. */
export function medianPercentPerRequest(
  measured: Pool,
  workOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null },
  workspace: string,
  thread: string,
  extraSamples: readonly RequestSample[] = [],
): number | null {
  const workPerPercent = measured.state?.present?.workPerPercent ?? null;
  if (workPerPercent === null || workPerPercent <= 0) return null;
  const samples: { readonly value: number; readonly weight: number }[] = [];
  for (const charge of measured.charges) {
    const who = workOf(charge);
    if (who.workspace !== workspace || who.thread !== thread) continue;
    const reqs = charge.requests ?? 1;
    if (reqs > 0 && charge.work > 0) samples.push({ value: charge.work / reqs / workPerPercent, weight: reqs });
  }
  if (samples.length === 0) {
    for (const sample of extraSamples) {
      if (sample.requests > 0 && sample.work > 0) samples.push({ value: sample.work / sample.requests / workPerPercent, weight: sample.requests });
    }
  }
  return weightedMedian(samples);
}

/** Computes lower and upper quartile percent used by finished threads of each work type over the last four weeks on one pool. */
export function taskQuartilesOn(
  measured: Pool,
  workOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null; readonly purpose: { readonly "work-type": WorkType | null } },
): { readonly byType: ReadonlyMap<WorkType, { readonly q1: number; readonly q3: number }>; readonly overall: { readonly q1: number; readonly q3: number } | null } {
  const present = measured.state?.present ?? null;
  if (present === null || present.workPerPercent === null || present.workPerPercent <= 0) return { byType: new Map(), overall: null };
  const { workPerPercent, start, to } = present;
  const perType = new Map<WorkType, Map<string, { work: number; latest: Seconds }>>();
  const all = new Map<string, { work: number; latest: Seconds }>();
  const add = (ws: string | null, th: string | null, type: WorkType | null, work: number, latest: Seconds): void => {
    if (ws === null || th === null || work <= 0) return;
    const key = `${ws}\n${th}`;
    const total = all.getOrInsertComputed(key, () => ({ work: 0, latest }));
    total.work += work;
    total.latest = Math.max(total.latest, latest);
    if (type === null) return;
    const own = perType.getOrInsertComputed(type, () => new Map()).getOrInsertComputed(key, () => ({ work: 0, latest }));
    own.work += work;
    own.latest = Math.max(own.latest, latest);
  };
  for (const past of measured.before().filter(({ end }) => end > start - WEEKS_BEFORE * WEEK && end <= to)) {
    for (const one of past.works) {
      const who = workOf(one);
      add(who.workspace, who.thread, one["work-type"], one.work, one.interval);
    }
  }
  for (const charge of measured.charges) {
    const who = workOf(charge);
    add(who.workspace, who.thread, who.purpose["work-type"], charge.work, charge.interval);
  }
  const finishedQuartiles = (map: ReadonlyMap<string, { readonly work: number; readonly latest: Seconds }>): { readonly q1: number; readonly q3: number } | null => {
    const values = [...map.values()].filter(({ latest }) => latest < to - DAY).map(({ work }) => work / workPerPercent).sort((a, b) => a - b);
    return values.length < ENOUGH_FINISHED ? null : { q1: quantile(values, 0.25), q3: quantile(values, 0.75) };
  };
  const byType = new Map<WorkType, { readonly q1: number; readonly q3: number }>();
  for (const [type, map] of perType) {
    const q = finishedQuartiles(map);
    if (q !== null) byType.set(type, q);
  }
  return { byType, overall: finishedQuartiles(all) };
}

/** What `need.ask` would cost for a thread on its weekly pools, or `null` when it cannot be asked. */
export function askOfferOf(params: {
  readonly weekly: readonly Pool[];
  readonly workOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null };
  readonly workspace: string;
  readonly thread: string;
  readonly startedThreads: number;
  readonly hasNeed: boolean;
  readonly extraSamples?: (pool: Pool) => readonly RequestSample[];
}): AskOffer | null {
  const { weekly, workOf, workspace, thread, startedThreads, hasNeed, extraSamples } = params;
  if (hasNeed || weekly.length === 0) return null;
  let maxCost: number | null = null;
  let maxUsed = 0;
  for (const pool of weekly) {
    const perRequest = medianPercentPerRequest(pool, workOf, workspace, thread, extraSamples?.(pool) ?? []);
    if (perRequest !== null) maxCost = maxCost === null ? perRequest : Math.max(maxCost, perRequest);
    let used = 0;
    for (const charge of pool.state?.present?.charges ?? []) {
      const who = workOf(charge);
      if (who.workspace === workspace && who.thread === thread) used += charge.percent;
    }
    maxUsed = Math.max(maxUsed, used);
  }
  if (maxCost === null) return null;
  return {
    cost: tenth(maxCost),
    "worth-it": maxUsed >= 1 - NEARLY || startedThreads > 0,
    used: tenth(maxUsed),
    "started-threads": startedThreads,
  };
}

/** Renders a stored `thread_need` into its API `Need` view (`asking`, `given`, or `none`), or `null` when none stands. */
export function needViewOf(params: {
  readonly stored: StoredNeed | null;
  readonly removals: readonly WorkspaceRemoval[];
  readonly weekly: readonly Pool[];
  readonly workOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null; readonly purpose: { readonly "work-type": WorkType | null } };
  readonly extraSamples?: (pool: Pool) => readonly RequestSample[];
}): Need | null {
  const { stored, removals, weekly, workOf, extraSamples } = params;
  if (stored === null || stored.endedAt !== null || removalOf(stored, removals) !== null) return null;
  if (stored.answeredAt === null) return { state: "asking", since: time(stored.at) };
  const parsed = stored.answer;
  if (parsed === null || parsed.kind === "none") return { state: "none" };

  if (parsed.kind === "requests") {
    let worst: { readonly low: number; readonly high: number; readonly per: number } | null = null;
    for (const pool of weekly) {
      const per = medianPercentPerRequest(pool, workOf, stored.workspace, stored.thread, extraSamples?.(pool) ?? []);
      if (per === null) continue;
      const candidate = { low: parsed.low * per, high: parsed.high * per, per };
      if (worst === null || candidate.high > worst.high) worst = candidate;
    }
    if (worst === null) return { state: "none" };
    const low = tenth(worst.low);
    const high = Math.max(low, tenth(worst.high));
    const count = parsed.low === parsed.high ? `${parsed.low} ${parsed.low === 1 ? "request" : "requests"}` : `${parsed.low}–${parsed.high} requests`;
    const result: NeedStated = { state: "given", low, high, what: parsed.what, how: `${count} at ${tenth(worst.per)}%` };
    return result;
  }

  // Tasks mode: lower and upper quartile of finished threads of each work type.
  let worst: { readonly low: number; readonly high: number; readonly how: string } | null = null;
  for (const pool of weekly) {
    const { byType, overall } = taskQuartilesOn(pool, workOf);
    let lowSum = 0;
    let highSum = 0;
    const parts: string[] = [];
    let ok = true;
    for (const task of parsed.tasks) {
      const q = byType.get(task.type) ?? overall;
      if (q === null) {
        ok = false;
        break;
      }
      lowSum += task.low * q.q1;
      highSum += task.high * q.q3;
      parts.push(parsed.tasks.length === 1 ? `${tenth(q.q1)}–${tenth(q.q3)}% a task` : `${task.type} ${tenth(q.q1)}–${tenth(q.q3)}%`);
    }
    if (!ok) continue;
    const candidate = { low: lowSum, high: highSum, how: parts.join(", ") };
    if (worst === null || candidate.high > worst.high) worst = candidate;
  }
  if (worst === null) return { state: "none" };
  const low = tenth(worst.low);
  const high = Math.max(low, tenth(worst.high));
  return { state: "given", low, high, what: parsed.what, how: worst.how };
}

/** Puts the agent's high estimate first in `OverrideOffer.amounts`, deduplicated and clamped to valid override tenths. */
export function amountsWithNeed(defaults: readonly number[], need: Need | null): OverrideOffer["amounts"] {
  if (need?.state !== "given") return [...defaults];
  const high = Math.min(100, tenth(need.high));
  if (high < 0.1) return [...defaults];
  return [high, ...defaults.filter((one) => one !== high)];
}

/**
 * Pays what a question's answer used in one interval from the reserve (as an override pays), capped to one request's share
 * when other requests ran in the same five-minute interval so earlier ordinary work stays on its budget.
 */
export function needsIn(
  charges: readonly Charge[],
  needs: readonly StoredNeed[],
  interval: Seconds,
  whoseOf: WhoseOf,
  budgetOf: BudgetOf,
  removals: readonly WorkspaceRemoval[] = [],
): PaidBack[] {
  if (charges.length === 0 || needs.length === 0) return [];
  const to = interval + INTERVAL;
  const active = needs.filter((one) => {
    const began = one.askBeganAt ?? one.answeredAt;
    if (began === null) return false;
    const ended = one.answeredAt ?? began;
    if (began >= to || ended < interval) return false;
    const removed = removalOf(one, removals, to);
    if (removed !== null && !(interval < removed.at && removed.at > one.at)) return false;
    return true;
  });
  if (active.length === 0) return [];
  const byThread = Map.groupBy(active, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const paid: PaidBack[] = [];
  for (const charge of charges) {
    const { workspace, thread } = whoseOf(charge);
    if (workspace === null || thread === null) continue;
    const own = byThread.get(`${workspace}\n${thread}`);
    if (own === undefined || own.length === 0) continue;
    const remaining = ordinaryOf(charge);
    if (remaining <= NEARLY) continue;
    const reqs = Math.max(1, charge.requests ?? 1);
    const askShare = Math.min(remaining, (charge.percent * own.length) / reqs);
    if (askShare <= NEARLY) continue;
    paid.push({
      interval: charge.interval,
      client: charge.client,
      session: charge.session,
      model: charge.model,
      budget: budgetOf(charge),
      kind: "need",
      allowance: `need-${own[0]!.number}`,
      percent: askShare,
    });
  }
  return paid;
}
