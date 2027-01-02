import { NEARLY } from "../budgets/payments.ts";
import { tenth } from "../budgets/tenths.ts";
import { WEEKS_BEFORE } from "../budgets/waiting.ts";
import type { AskOffer, KnownProvider, Need, OverrideOffer, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { Pool, WhoseOf } from "../pools/pools.ts";
import { DAY, INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import type { PaidBack, WorkspaceRemoval } from "../store/store.ts";
import type { StoredRunSpan } from "./types.ts";
import { removalOf } from "../allowances/overrides.ts";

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

/** Puts the agent's high estimate first in `OverrideOffer.amounts`, deduplicated and clamped to valid override tenths. */
export function amountsWithNeed(defaults: readonly number[], need: Need | null): OverrideOffer["amounts"] {
  if (need?.state !== "given") return [...defaults];
  const high = Math.min(100, tenth(need.high));
  if (high < 0.1) return [...defaults];
  return [high, ...defaults.filter((one) => one !== high)];
}

/** Overlap in milliseconds between `[began, ended]` and `[from, to)`, returning at least 1 ms when a zero-length span falls inside the interval. */
function overlapMs(began: number, ended: number, from: number, to: number): number {
  const start = Math.max(began, from);
  const stop = Math.min(Math.max(ended, began), to);
  if (stop > start) return stop - start;
  return began === ended && began >= from && began < to ? 1 : 0;
}

/** Whether a run span is a hook-admitted estimate question eligible for reserve payment. */
export const isAdmittedAskSpan = (
  span: Pick<StoredRunSpan, "kind" | "needNumber" | "needAdmittedAt">,
): span is StoredRunSpan & { readonly kind: "asked"; readonly needNumber: number; readonly needAdmittedAt: Seconds } =>
  span.kind === "asked" && span.needNumber != null && span.needAdmittedAt != null;

/**
 * Projects `TurnStore.run_span` rows as they stood when interval `[to - INTERVAL, to)` ended:
 * - Spans whose begin was recorded at or after `to` (`beganAt >= to`) were not yet known and are excluded.
 * - Spans whose end was not yet recorded before `to` (`endedAt === null || endedAt >= to`) stay open through `to`.
 * - Question hook admission (`needAdmittedAt`) counts only once recorded before `to` (`needAdmittedAt < to`).
 * Because begin fields (`beganAt`, `beganMs`, `provider`, `kind`, `needNumber`), hook admission (`needAdmittedAt`),
 * and end fields (`endedAt`, `endedMs`) are each write-once in `TurnStore`, this projection gives the same spans for
 * an interval whenever it is counted.
 */
export function runSpansAsOf(runs: readonly StoredRunSpan[], to: Seconds): StoredRunSpan[] {
  const out: StoredRunSpan[] = [];
  for (const one of runs) {
    if (one.beganAt >= to) continue;
    if (one.refusedAt != null && one.refusedAt < to) continue;
    const ended = one.endedAt !== null && one.endedAt < to;
    const needAdmittedAt = one.needAdmittedAt != null && one.needAdmittedAt < to ? one.needAdmittedAt : null;
    out.push({
      ...one,
      needAdmittedAt,
      refusedAt: null,
      endedAt: ended ? one.endedAt : null,
      endedMs: ended ? one.endedMs : null,
    });
  }
  return out;
}

/**
 * Pays what a hook-admitted question's run used in one five-minute interval from the reserve: all of the thread's
 * charge when the admitted question's run was its only admitted run in that interval, or the time-proportional share
 * of the interval when other runs of the thread ran in the same interval. Driven solely by `TurnStore.run_span` rows
 * recorded before `interval + INTERVAL` (each `asked` span carries its question order number from its message ID and
 * `needAdmittedAt` written once by the begin hook; refused or unasked question runs keep `needAdmittedAt: null` and
 * draw nothing from the reserve), reading nothing of the worker's later history so identical spans always produce the
 * same payment whenever counted.
 */
export function needsIn(
  charges: readonly Charge[],
  provider: KnownProvider,
  interval: Seconds,
  whoseOf: WhoseOf,
  budgetOf: BudgetOf,
  removals: readonly WorkspaceRemoval[] = [],
  runs: readonly StoredRunSpan[] = [],
): PaidBack[] {
  if (charges.length === 0 || runs.length === 0) return [];
  const to = interval + INTERVAL;
  const fromMs = interval * 1000;
  const toMs = to * 1000;
  const visible = runSpansAsOf(runs, to);
  const activeAsks = visible.filter((one) => {
    if (!isAdmittedAskSpan(one)) return false;
    if (one.provider !== null && one.provider !== provider) return false;
    if (overlapMs(one.beganMs, one.endedMs ?? toMs, fromMs, toMs) <= 0) return false;
    const removed = removalOf({ workspace: one.workspace, number: one.needNumber }, removals, to);
    return removed === null || (interval < removed.at && removed.at > one.beganAt);
  });
  if (activeAsks.length === 0) return [];
  const askByThread = Map.groupBy(activeAsks, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const runsByThread = Map.groupBy(visible, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const paid: PaidBack[] = [];
  for (const charge of charges) {
    const { workspace, thread } = whoseOf(charge);
    if (workspace === null || thread === null) continue;
    const key = `${workspace}\n${thread}`;
    const own = askByThread.get(key);
    if (own === undefined || own.length === 0) continue;
    const remaining = ordinaryOf(charge);
    if (remaining <= NEARLY) continue;

    const askMs = own.reduce((sum, one) => sum + overlapMs(one.beganMs, one.endedMs ?? toMs, fromMs, toMs), 0);
    if (askMs <= 0) continue;
    let otherMs = 0;
    for (const one of runsByThread.get(key) ?? []) {
      if ((one.provider !== null && one.provider !== provider) || isAdmittedAskSpan(one)) continue;
      otherMs += overlapMs(one.beganMs, one.endedMs ?? toMs, fromMs, toMs);
    }
    const share = otherMs <= 0 ? 1 : askMs / (askMs + otherMs);
    const askShare = Math.min(remaining, charge.percent * share);
    if (askShare <= NEARLY) continue;
    paid.push({
      interval: charge.interval,
      client: charge.client,
      session: charge.session,
      model: charge.model,
      budget: budgetOf(charge),
      kind: "need",
      allowance: `need-${own[0]!.needNumber}`,
      percent: askShare,
    });
  }
  return paid;
}
