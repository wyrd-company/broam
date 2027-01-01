import assert from "node:assert/strict";
import { test } from "node:test";

import { removalOf } from "../src/allowances/overrides.ts";
import { withEditedBudget, withNewBudget, withoutWorkspace, type There } from "../src/budgets/budgets.ts";
import { budgetFor, inOrder, reserveOn, sliceOn, UNASSIGNED } from "../src/budgets/division.ts";
import { NEARLY } from "../src/budgets/payments.ts";
import type { Going } from "../src/decisions/standing.ts";
import { measure } from "../src/pools/measure.ts";
import type { Pool } from "../src/pools/pools.ts";
import type { AccountReadings } from "../src/sources/xolotl.ts";
import { DAY, HOUR, INTERVAL, intervalAt, MINUTE, poolId, WEEK, type Interval, type Limit, type Reading, type Seconds, type Usage, type UsageIn } from "../src/pools/types.ts";
import { EXPECTED_RESET, PROMOTION, Store, WORKSPACE_HELD, WORKSPACE_REMOVED, type PaidBack, type Person } from "../src/store/store.ts";
import type { StoredRelease } from "../src/store/turn-store.ts";
import { workedOut } from "./running.ts";
import { MONDAY, used } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

// What is written down for an interval depends only on what was recorded until it ended, on the shares and on what
// waits. So random weeks are played three times at once, with the same record: with every pass, with a random part of
// the passes left out, and with those and a restart before many of them. What is written down has to be the same.

const END = MONDAY + 6.5 * DAY;
/** US dollars that one percent takes. */
const TAKES = 14;
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const [CLAUDE, FABLE, SHORT] = [{ window: "7d", length: WEEK }, { window: "7d-fable", length: WEEK }, { window: "5h", length: 5 * HOUR }].map((one) => ({ provider: "claude", account: "claude-1", ...one })) as [Limit, Limit, Limit];
const [GEMINI, OTHERS] = [{ window: "gemini-weekly", length: WEEK }, { window: "3p-weekly", length: WEEK }].map((one) => ({ provider: "antigravity", account: "google-1", ...one })) as [Limit, Limit];
const THERE: There = { pools: new Map([["claude/7d", "Claude"], ["antigravity/gemini-weekly", "Gemini"]]), sources: new Set([JSON.stringify(["workspace", "box"]), JSON.stringify(["workspace", "den"])]) };
const SHARES = { shop: 40, "shop/one": 25, docs: 20, tools: 10 };
const OWNERS = [...Object.keys(SHARES), UNASSIGNED];
const OPUS = "claude-opus-5-6";
const NEW = "claude-fable-5-2";
const GEM = "gemini-3.8-pro";
const TYPES = ["review", "implementation"] as const;
/** What waits all the time. */
const WAITS = [["docs", "review", OPUS, 9], ["docs", "implementation", NEW, 4], ["tools", "review", OPUS, 3], ["shop", "review", GEM, 5], ["tools", null, OPUS, 1]] as const;

type Random = () => number;
/** One conversation: what it uses in each interval of a stretch, in percent of its limit. */
interface Conversation {
  readonly session: string;
  readonly model: string;
  readonly client: string;
  readonly from: Seconds;
  readonly to: Seconds;
  readonly pace: number;
}
interface Doing {
  readonly at: Seconds;
  readonly what: (broam: Wired) => void;
}

/** A limit that is used while the story is told: it counts exactly, says whole percents, and begins anew at its resets. */
class Provider {
  readonly limit: Limit;
  readonly #draws: (model: string) => boolean;
  /** When each of its weeks began, from when on it was used, and the reset that it names. */
  readonly #weeks: readonly { readonly start: Seconds; readonly first: Seconds; readonly resetsAt: Seconds }[];
  level: number;
  /** US dollars that one percent takes in an interval. */
  takes: (start: Seconds) => number = () => TAKES;
  constructor(limit: Limit, draws: (model: string) => boolean, level: number, weeks: readonly { readonly start: Seconds; readonly first: Seconds; readonly resetsAt: Seconds }[]) {
    [this.limit, this.#draws, this.level, this.#weeks] = [limit, draws, level, weeks];
  }
  add(start: Seconds, usage: readonly Usage[]): void {
    if (this.#weeks.some((week) => week.start > start - INTERVAL && week.start <= start)) this.level = 0;
    for (const { model, price } of usage) if (this.#draws(model!)) this.level += price / this.takes(start);
  }
  read(at: Seconds): Reading {
    const week = this.#weeks.findLast(({ start }) => start <= at)!;
    // Nobody has used it yet, so the provider names no reset.
    return at < week.first ? { at, used: 0, resetsAt: null } : { at, used: Math.min(100, Math.floor(this.level + 1e-9)), resetsAt: week.resetsAt };
  }
}

/** What happened to a story on its way, so that a seed can be held to it. */
interface Reached {
  /** A pass that found a week over, settled it and counted some of the next one. */
  overReset: number;
  /** A pool that appeared while no pass was made, and was counted. */
  appeared: number;
  /** A week that turned out to have begun later than was thought when some of it was counted. */
  movedBegin: number;
  /** A week that no reading confirmed for a day. */
  silentDay: number;
  /** Promotions that really began or ended while nobody read Claude, with ten points or more in the next reading. */
  promotionUnread: number;
  /** What allowances paid, in percent. */
  paid: number;
  /** What overrides paid, in percent. */
  overridePaid: number;
  /** Overrides granted inside a late-counted stretch that paid for work. */
  overrideGrantedLate: number;
  /** Grant presses sent again inside a late-counted stretch. */
  overridePressRepeatedLate: number;
  /** Overrides withdrawn inside a late-counted stretch after paying for work. */
  overrideWithdrawnLate: number;
  /** Finite overrides that ran out inside a late-counted stretch. */
  overrideRanOutLate: number;
  /** Intervals where stacked overrides (two or more) paid for charges on the same thread. */
  overrideStacked: number;
  /** Charges paid together by both an override and a returning lender's allowance. */
  overrideAndReturning: number;
  /** Workspace removals, undos, and cover edits that took effect on the way. */
  removals: number;
  undos: number;
  /** Overrides ended by a workspace removal and restored by undoing a removal. */
  overrideEndedByRemoval: number;
  overrideRestoredByUndo: number;
  /** Promotions and estimates that were recorded, replaced or taken back inside a stretch that is counted late. */
  promotionChangedLate: number;
  /** What ready releases paid, in percent, and those that were made or ended inside a late-counted stretch after paying. */
  releasePaid: number;
  releaseChangedLate: number;
  estimateChangedLate: number;
  /** Looks that found the open week charged less than the look before, for work that was there already, because the account turned out to be used elsewhere. */
  foundElsewhere: number;
}

async function play(seed: number): Promise<Reached> {
  let state = seed * 7919;
  const random: Random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const within = (from: number, to: number): number => from + random() * (to - from);
  const time = (from: Seconds, to: Seconds): Seconds => Math.floor(within(from, to));
  const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
  const oneIn = (count: number): boolean => random() * count < 1;

  // When the weeks begin, by their date or ahead of it, and how long nobody uses the next one.
  const resets = [time(MONDAY + 1.5 * DAY, MONDAY + 3 * DAY)];
  resets.push(resets[0]! + time(1.4 * DAY, 2.5 * DAY));
  const idle = resets.map((reset) => ({ from: reset, to: reset + (oneIn(2) ? 0 : time(0, 1.7 * DAY)) }));
  const weeks = [{ start: MONDAY - DAY, first: MONDAY - DAY, resetsAt: oneIn(2) ? resets[0]! : MONDAY + 6 * DAY }, ...idle.map(({ from, to }, index) => ({ start: from, first: to, resetsAt: index === 0 && oneIn(3) ? Math.max(resets[1]!, to + HOUR) : to + WEEK }))];
  const googles = time(MONDAY + 2 * DAY, MONDAY + 6 * DAY);
  const googleWeeks = [{ start: MONDAY - DAY, first: MONDAY - DAY, resetsAt: googles }, { start: googles, first: googles, resetsAt: googles + WEEK }];
  const shorts = Array.from({ length: 40 }, (_, index) => ({ start: MONDAY + index * 5 * HOUR, first: MONDAY + index * 5 * HOUR, resetsAt: MONDAY + (index + 1) * 5 * HOUR }));
  // Some limits appear only on the way.
  const appears = new Map([[FABLE, time(MONDAY, MONDAY + 5 * DAY)], [GEMINI, oneIn(2) ? MONDAY : time(MONDAY, MONDAY + 4 * DAY)], [OTHERS, oneIn(3) ? MONDAY : time(MONDAY, MONDAY + 4 * DAY)], [SHORT, oneIn(2) ? MONDAY : END]]);
  const isThere = (limit: Limit, at: Seconds): boolean => at >= (appears.get(limit) ?? 0);
  const claude = [new Provider(CLAUDE, () => true, within(0, 15), weeks), new Provider(FABLE, (model) => model === NEW, within(0, 15), weeks), new Provider(SHORT, () => true, 0, shorts)];
  const google = [new Provider(GEMINI, (model) => model === GEM, within(0, 30), googleWeeks), new Provider(OTHERS, (model) => model !== GEM, within(0, 30), googleWeeks)];
  // When a promotion for Claude begins and ends.
  const [raise, drop] = [MONDAY + 0.5 * DAY + (((seed * 6101) % 89) / 89) * 1.5 * DAY, MONDAY + 2.5 * DAY + (((seed * 7919) % 97) / 97) * 3 * DAY].map(Math.floor) as [Seconds, Seconds];
  /** When nobody can read Claude: often around a reset, for up to more than a day, and often for hours in which a promotion begins or ends. */
  const outages = [...[raise, drop].flatMap((at) => (seed % 4 === 1 || oneIn(2) ? [{ from: at - time(HOUR, 10 * HOUR), to: at + time(HOUR, 10 * HOUR) }] : [])), ...resets.flatMap((reset) => (oneIn(2) ? [{ from: reset - time(0, HOUR), to: reset + time(0, oneIn(3) ? 1.6 * DAY : 5 * HOUR) }] : [])), ...Array.from({ length: 4 }, () => { const from = time(MONDAY, END); return { from, to: from + time(0, 6 * HOUR) }; })];
  const isRead = (at: Seconds): boolean => !outages.some(({ from, to }) => at >= from && at < to) && !oneIn(12);

  // Who works, for whom, and when anybody knows it.
  const doings: Doing[] = [];
  const conversations: Conversation[] = [];
  /** Independent record of thread parents and session ownership for the oracle, keyed by when Broam learns each fact. */
  const parentEvents: { readonly at: Seconds; readonly id: string; readonly parent: string | null }[] = [];
  const sessionEvents: { readonly at: Seconds; readonly session: string; readonly thread: string }[] = [];
  const knownThreads = new Set<string>();
  const thread = (id: string, at: Seconds, parent: string | null = null): void => {
    doings.push({
      at,
      what: ({ store, labels }) => {
        if (store === often && store.isJoined("box")) {
          knownThreads.add(id);
          parentEvents.push({ at, id, parent });
        }
        store.saveThreads([{ workspace: "box", id, project: "p", title: id, parent, group: null, latestRun: "run", latestRunAt: at }]);
        labels.follow();
      },
    });
  };
  const says = (id: string, at: Seconds, owner: string | null, type: string | null): void => void doings.push({ at, what: ({ labels }) => labels.say("box", id, { ...(owner === null ? {} : { owner }), "work-type": type }, PERSON) });
  const converses = (id: string, conversation: Omit<Conversation, "session">, owner: string, type: string | null, knownLate: boolean): void => {
    const { from } = conversation;
    conversations.push({ session: id, ...conversation });
    const seen = knownLate ? from + time(0, 1.3 * DAY) : from - 60;
    if (knownLate && oneIn(8)) return;
    thread(id, seen);
    if (oneIn(8)) {
      // A child of the thread is taken for the one whose conversation it is.
      thread(`${id}-child`, seen + 1, id);
      doings.push({
        at: seen + 2,
        what: ({ store }) => {
          if (store === often && store.isJoined("box") && knownThreads.has(`${id}-child`)) sessionEvents.push({ at: seen + 2, session: id, thread: `${id}-child` });
          store.saveSessions("box", `${id}-child`, "run", [id], seen + 2);
        },
      });
    }
    const later = seen + 3 + (oneIn(3) ? time(0, 6 * HOUR) : 0);
    doings.push({
      at: later,
      what: ({ store }) => {
        if (store === often && store.isJoined("box") && knownThreads.has(id)) sessionEvents.push({ at: later, session: id, thread: id });
        store.saveSessions("box", id, "run", [id], later);
      },
    });
    if (!oneIn(6)) says(id, oneIn(3) ? seen + time(0, DAY) : seen + 4, owner === UNASSIGNED ? null : owner, type);
    if (oneIn(5)) says(id, seen + time(0, 2 * DAY), oneOf(Object.keys(SHARES)), oneOf(TYPES));
  };
  const client = (): string => (oneIn(6) ? "agents/two" : "agents/box");
  for (const [index, week] of weeks.entries()) {
    const [from, to] = [Math.max(MONDAY, week.first), weeks[index + 1]?.start ?? END];
    if (to - from < 2 * HOUR) continue;
    // Some owners use more than their share and others much less, until the pool is about down to its reserve.
    const fill = within(75, 108) / ((to - from) / INTERVAL);
    const wants = OWNERS.map(() => (oneIn(2) ? within(0.1, 0.4) : within(1, 2)));
    const all = wants.reduce((sum, one) => sum + one, 0);
    for (const [which, owner] of OWNERS.entries()) {
      // A lender does little for most of the week, and then comes back.
      const back = wants[which]! < 0.5 && oneIn(2) ? time(from + 0.7 * (to - from), to) : null;
      converses(`${owner}-${index}`, { model: OPUS, client: client(), from, to, pace: (wants[which]! / all) * fill }, owner, null, oneIn(3));
      if (back !== null) converses(`${owner}-${index}-back`, { model: oneIn(3) ? NEW : OPUS, client: client(), from: back, to, pace: within(0.05, 0.25) }, owner, null, oneIn(4));
    }
    for (const [type, count] of [["review", 8], ["implementation", 7]] as const) {
      const [pace, model] = [within(0.005, 0.04), oneOf([OPUS, OPUS, NEW])];
      for (let one = 0; one < count; one++) {
        const begins = time(from, from + Math.min(0.6 * (to - from), 9 * HOUR));
        converses(`${type}-${index}-${one}`, { model, client: client(), from: begins, to: Math.min(to, begins + time(INTERVAL, 2 * HOUR)), pace: pace * within(0.3, 1.7) }, oneOf(Object.keys(SHARES)), type, oneIn(3));
      }
    }
  }
  for (let one = 0; one < 45; one++) {
    const from = time(MONDAY, END);
    converses(`google-${one}`, { model: oneOf([GEM, GEM, "claude-opus-5-6-thinking"]), client: oneIn(5) ? "agents/den" : client(), from, to: from + time(INTERVAL, 12 * HOUR), pace: within(0.02, 0.2) }, oneOf(OWNERS), oneOf(TYPES), oneIn(3));
  }
  // Grant random overrides (including day 1, multi-pool, stacked on the same thread, small finite ones that run out, returning lenders, no-limit, on parent threads), resend presses, and withdraw some.
  let pressCount = 0;
  interface ScheduledOverride {
    id: string;
    number: number;
    grantAt: Seconds;
    withdrawn: boolean;
    readonly index: number;
    readonly thread: string;
    readonly amount: number | "no-limit";
    readonly withdrawAt: Seconds | null;
    readonly repeatAt: Seconds | null;
    readonly pools: readonly { readonly provider: "claude"; readonly account: string; readonly window: string; readonly periodStart: Seconds; readonly until: Seconds }[];
  }
  const scheduledOverrides: ScheduledOverride[] = [];
  const scheduleGrant = (threadId: string, grantAt: Seconds, to: Seconds, amount: number | "no-limit", pools: ScheduledOverride["pools"], canWithdraw = true): void => {
    const changeId = `ov-press-${++pressCount}`;
    const withdrawAt = canWithdraw && oneIn(2) && grantAt + 3 * INTERVAL < to ? time(grantAt + INTERVAL, Math.min(to - INTERVAL, grantAt + 12 * HOUR)) : null;
    const repeatAt = oneIn(2) && grantAt + 2 * INTERVAL < to ? time(grantAt + INTERVAL, Math.min(to - INTERVAL, grantAt + 12 * HOUR)) : null;
    const record: ScheduledOverride = { id: "", number: 0, grantAt, withdrawn: false, index: pressCount, thread: threadId, amount, withdrawAt, repeatAt, pools };
    scheduledOverrides.push(record);
    const sendPress = ({ changes, store }: Wired): void => {
      if (store.change(changeId) === null && !store.isJoined("box")) return;
      const answer = changes.make(changeId, "override.grant", PERSON, () => ({
        answer: { id: store.addOverride({ changeId, workspace: "box", thread: threadId, provider: "claude", model: OPUS, amount, at: now, by: PERSON, pools }).id },
      }));
      record.id = answer["id"] as string;
      if (record.number === 0) {
        const ov = store.override(record.id)!;
        record.number = ov.number;
        record.grantAt = ov.at;
      }
    };
    doings.push({ at: grantAt, what: sendPress });
    if (repeatAt !== null) doings.push({ at: repeatAt, what: sendPress });
    if (withdrawAt !== null) {
      doings.push({
        at: withdrawAt,
        what: ({ store }) => {
          if (record.id === "" || !store.isJoined("box")) return;
          const ov = store.override(record.id);
          if (ov === null || removalOf(ov, store.removals()) !== null) return;
          if (store.withdrawOverride(record.id, withdrawAt)) record.withdrawn = true;
        },
      });
    }
  };
  for (const [index, week] of weeks.entries()) {
    const [from, to] = [Math.max(MONDAY, week.first), weeks[index + 1]?.start ?? END];
    if (to - from < 2 * HOUR) continue;
    for (const owner of OWNERS) {
      // Grant a small override late in the week on returning-lender threads (when the pool is down to its reserve) so one charge is paid by both an override and a returning lender's allowance.
      const backConv = conversations.find((one) => one.session === `${owner}-${index}-back`);
      if (backConv !== undefined && backConv.from + 2 * INTERVAL < to) {
        const lateFrom = Math.max(backConv.from, Math.floor(from + 0.85 * (to - from)));
        if (lateFrom + INTERVAL < to) {
          const backAt = time(lateFrom, to - INTERVAL);
          scheduleGrant(`${owner}-${index}-back`, backAt, to, 0.1, [{ provider: "claude", account: "claude-1", window: "7d", periodStart: week.start, until: week.resetsAt }], false);
        }
      }
      if (!oneIn(3)) continue;
      const grantAt = time(from + INTERVAL, to - INTERVAL);
      const threadId = `${owner}-${index}`;
      const amount = oneIn(6) ? ("no-limit" as const) : oneOf([0.2, 0.5, 1, 2]);
      const pools = oneIn(3)
        ? [{ provider: "claude" as const, account: "claude-1", window: "7d", periodStart: week.start, until: week.resetsAt }, { provider: "claude" as const, account: "claude-1", window: "7d-fable", periodStart: week.start, until: week.resetsAt }]
        : [{ provider: "claude" as const, account: "claude-1", window: "7d", periodStart: week.start, until: week.resetsAt }];
      scheduleGrant(threadId, grantAt, to, amount, pools);
      // Stack a second finite override on the same thread so payment order (older before newer) is exercised and checked by the oracle.
      if (amount !== "no-limit" && oneIn(2) && grantAt + 4 * INTERVAL < to) {
        const secondAt = time(grantAt + 1, Math.min(to - INTERVAL, grantAt + 3 * INTERVAL));
        scheduleGrant(threadId, secondAt, to, oneOf([0.2, 0.5, 1]), pools, false);
      }
    }
  }
  const isGoogle = ({ session }: Conversation): boolean => session.startsWith("google");

  // What the providers say of it. In some weeks Claude's limit is raised only from `raise` until `drop`, and work takes as much more of it before and after.
  const takes = (start: Seconds): number => (seed % 4 !== 1 || (start >= raise && start < drop) ? TAKES : TAKES / 1.6);
  claude[0]!.takes = takes;
  // Nobody works with Claude at night and in the first hours after the interval of a reset, and somebody uses the account elsewhere, then and by day.
  const isAfterReset = (start: Seconds): boolean => resets.some((reset) => start > reset && start < reset + 3 * HOUR);
  const isNight = (start: Seconds): boolean => (start - MONDAY) % DAY >= 18 * HOUR || isAfterReset(start);
  const elsewhere = (start: Seconds): number => (isAfterReset(start) ? 0.12 : isNight(start) ? 0.05 : 0.02);
  const intervals: Interval[] = [];
  let lastRead: Reading | null = null;
  let promotionUnread = 0;
  const [read, between] = [new Map<Limit, Reading[]>(), new Map<Limit, Reading[]>()];
  for (let start = MONDAY; start < END; start += INTERVAL) {
    const usage = conversations.filter(({ from, to }) => from < start + INTERVAL && to > start && !idle.some((gap) => start + INTERVAL > gap.from && start < gap.to) && oneIn(3)).filter((one) => isGoogle(one) || !isNight(start)).map((one) => used(one.session, 3 * one.pace * (isGoogle(one) ? TAKES : takes(start)) * within(0.5, 1.5), { model: one.model, client: one.client, ...(isGoogle(one) ? { provider: "antigravity", account: "" } : {}) }));
    intervals.push({ start, usage });
    // What was read between two intervals gives way to what the next one brings, so that it leaves nothing behind.
    const isReadNow = isRead(start);
    for (const one of claude) {
      if (isThere(one.limit, start) && isReadNow) between.getOrInsertComputed(one.limit, () => []).push(one.read(start + 2 * MINUTE));
      if (one === claude[0] && isReadNow) {
        const now = one.read(start + 2 * MINUTE);
        if (seed % 4 === 1 && lastRead !== null && now.resetsAt === lastRead.resetsAt && now.used - lastRead.used >= 10) promotionUnread += [raise, drop].filter((at) => at > lastRead!.at && at < start).length;
        lastRead = now;
      }
      one.add(start, usage.filter(({ provider }) => provider === "claude"));
      if (one === claude[0] && !idle.some((gap) => start + INTERVAL > gap.from && start < gap.to)) one.level += elsewhere(start);
      if (isThere(one.limit, start) && isReadNow) read.getOrInsertComputed(one.limit, () => []).push(one.read(start + 4 * MINUTE));
    }
    for (const one of google) {
      one.add(start, usage.filter(({ provider }) => provider === "antigravity"));
      if (!isThere(one.limit, start) || !oneIn(5)) continue;
      // More than one T3 Code server reads Antigravity, and what one of them has read can come much later.
      const [reading, at] = [one.read(start + 4 * MINUTE), start + 4 * MINUTE + (oneIn(5) ? time(0, 8 * HOUR) : time(1, 20))];
      doings.push({ at, what: ({ pools }) => pools.takeLimits("box", { accounts: ["google-1"], limits: [{ ...one.limit, ...reading }] }) });
    }
  }
  const latestOf = (limit: Limit, at: Seconds, isNow: boolean): Reading | undefined => {
    const [last, since] = [read.get(limit)?.findLast((one) => one.at <= at), isNow ? between.get(limit)?.findLast((one) => one.at <= at) : undefined];
    return since !== undefined && since.at > (last?.at ?? 0) ? since : last;
  };
  const accounts = (at: Seconds, isNow = false): AccountReadings[] => [{ provider: "claude", account: "claude-1", readings: claude.flatMap(({ limit }) => { const latest = latestOf(limit, at, isNow); return latest === undefined ? [] : [{ ...limit, ...latest }]; }) }];
  let now = MONDAY;
  const source = {
    accounts: async () => accounts(now, true).map((one) => ({ ...one, heldResets: null })),
    intervals: async (since: Seconds) => {
      const from = Math.max(0, (since - MONDAY) / INTERVAL);
      const closed = intervals.slice(from, from + 288).filter(({ start }) => start + INTERVAL <= now);
      return { next: closed.length === 0 ? since : closed.at(-1)!.start + INTERVAL, intervals: closed.map(({ start, usage }) => ({ interval: { start, usage: usage.map((one) => ({ ...one, account: one.account === "" ? null : one.account })) }, accounts: accounts(start + INTERVAL) })) };
    },
  };

  // Three hear the same announcements. A fourth measures the same work without any announcement.
  // What ready work was given: to an owner's threads, or to one thread and those that it started.
  const releases: StoredRelease[] = [];
  const going: Going = { releases, held: WAITS.flatMap(([owner, type, model, count]) => Array.from({ length: count }, (_, index) => ({ workspace: "box", thread: `wait-${owner}-${type}-${index}`, provider: model === GEM ? "antigravity" : "claude", model, goesOn: true }) as const)), claims: [] };
  const newOn = (store: Store): Wired => wired(store, source, () => now, () => going);
  const [often, seldom, restarted] = [new Store(null), new Store(null), new Store(null)];
  const control = newOn(new Store(null));
  const steady = newOn(often);
  const rare = newOn(seldom);
  let again = newOn(restarted);
  const all = (what: Doing["what"]): void => [steady, rare, again, control].forEach(what);
  all(({ store }) => store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now));
  all(({ store }) => store.join({ workspace: "den", name: "den", address: "http://den", clients: ["agents/den"], token: "t3", session: "{}" }, now));
  for (const [owner, type, , count] of WAITS) {
    for (let index = 0; index < count; index++) all(({ store, labels }) => { const id = `wait-${owner}-${type}-${index}`; store.saveThreads([{ workspace: "box", id, project: "p", title: id, parent: null, group: null, latestRun: "run", latestRunAt: now }]); labels.say("box", id, { owner, "work-type": type }, PERSON); });
  }
  for (const [owner, share] of Object.entries(SHARES)) all(({ changes, budgets }) => changes.make(owner, "", PERSON, () => ({ settings: budgets.settingsFor(withNewBudget(budgets.now(), { name: owner, owner, product: null, share, covers: owner === "tools" && seed % 2 === 0 ? [{ kind: "workspace", workspace: "box" }] : [] }, THERE)), setsLimit: true })));
  all(({ labels }) => labels.follow());
  // It turns out that one of them uses another account of Antigravity, which counted as the one that is measured until then.
  doings.push({ at: time(MONDAY + 3 * HOUR, END), what: ({ pools }) => pools.takeLimits("den", { accounts: ["google-2"], limits: [] }) });
  // The other one gets another key on the way, which has been used all the time.
  const joins = time(MONDAY, END);
  doings.push({ at: joins, what: ({ store }) => { if (!store.isJoined("box")) return; store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box", "agents/two"], token: "t2", session: "{}" }, joins); store.workspaceOf("t2", joins); } });

  /** The passes of those that leave some out, many of them across a reset. */
  const passes = new Set<Seconds>();
  const without = resets.flatMap((reset) => (oneIn(3) ? [] : [{ from: reset - time(0, 6 * HOUR), to: reset + time(0, 2 * DAY) }]));
  for (let at = MONDAY + INTERVAL; at < END; at += INTERVAL * Math.ceil(oneOf([1, 1, 1, within(1, 24), within(1, 144), within(1, 700)]))) if (!without.some(({ from, to }) => at > from && at < to)) passes.add(at);
  passes.add(END);

  // Removals, undos (some after an interval has been counted while removed), rejoins, and whole-period cover changes,
  // drawn from a separate RNG stream so the original seeds still exercise every reset/outage scenario too.
  let extraState = seed * 31337 + 17;
  const extraRand: Random = () => (extraState = (extraState * 48271) % 2147483647) / 2147483647;
  const extraTime = (from: Seconds, to: Seconds): Seconds => Math.floor(from + extraRand() * (to - from));
  let [removals, undos] = [0, 0];
  let changeNum = 0;
  let tokenNum = 10;
  const nearReset = (at: Seconds): boolean => [...resets, googles].some((reset) => Math.abs(reset - at) < 2 * HOUR);
  const weekAt = (at: Seconds): { readonly index: number; readonly start: Seconds; readonly resetsAt: Seconds; readonly to: Seconds } | null => {
    for (const [index, week] of weeks.entries()) {
      const to = weeks[index + 1]?.start ?? END;
      if (at >= Math.max(MONDAY, week.first) && at < to) return { index, start: week.start, resetsAt: week.resetsAt, to };
    }
    return null;
  };
  const removeAt1 = extraTime(MONDAY + 1.2 * DAY, MONDAY + 2.8 * DAY);
  const undoAt1 = removeAt1 + extraTime(INTERVAL + 10, 9 * MINUTE);
  if (!nearReset(removeAt1) && !nearReset(undoAt1)) {
    const w1 = weekAt(removeAt1 - 2 * INTERVAL);
    if (w1 !== null) scheduleGrant(`docs-${w1.index}`, removeAt1 - 2 * INTERVAL, w1.to, 2, [{ provider: "claude", account: "claude-1", window: "7d", periodStart: w1.start, until: w1.resetsAt }], false);
    const id = `rem-${++changeNum}`;
    doings.push({
      at: removeAt1,
      what: ({ store, budgets, changes }) => {
        const found = store.workspaces().find(({ id: of }) => of === "box");
        if (found === undefined) return;
        changes.make(id, "workspace.remove", PERSON, () => {
          const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), "box"));
          settings.set(WORKSPACE_REMOVED("box"), { at: removeAt1, clients: found.clients });
          settings.set(WORKSPACE_HELD("box"), null);
          return { settings };
        });
      },
    });
    doings.push({
      at: undoAt1,
      what: ({ changes }) => {
        try {
          changes.undo(`undo-${id}`, id, PERSON);
        } catch {
          // A reset may have ended the week before undo.
        }
      },
    });
    removals++;
    undos++;
  }
  const removeAt2 = extraTime(MONDAY + 3.2 * DAY, MONDAY + 4.8 * DAY);
  const rejoinAt2 = removeAt2 + extraTime(20 * MINUTE, 3 * HOUR);
  const coverAt2 = rejoinAt2 + extraTime(5 * MINUTE, 30 * MINUTE);
  const coverUndoAt2 = coverAt2 + extraTime(INTERVAL + 10, 8 * MINUTE);
  {
    const w2 = weekAt(removeAt2 - 2 * INTERVAL);
    if (w2 !== null) scheduleGrant(`shop-${w2.index}`, removeAt2 - 2 * INTERVAL, w2.to, 2, [{ provider: "claude", account: "claude-1", window: "7d", periodStart: w2.start, until: w2.resetsAt }], false);
    const id = `rem-${++changeNum}`;
    const rejoinToken = `tok-${++tokenNum}`;
    const coverId = `cov-${++changeNum}`;
    doings.push({
      at: removeAt2,
      what: ({ store, budgets, changes }) => {
        const found = store.workspaces().find(({ id: of }) => of === "box");
        if (found === undefined) return;
        changes.make(id, "workspace.remove", PERSON, () => {
          const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), "box"));
          settings.set(WORKSPACE_REMOVED("box"), { at: removeAt2, clients: found.clients });
          settings.set(WORKSPACE_HELD("box"), null);
          return { settings };
        });
      },
    });
    doings.push({
      at: rejoinAt2,
      what: ({ store }) => {
        if (store.isJoined("box")) return;
        store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: rejoinToken, session: "{}" }, rejoinAt2);
      },
    });
    doings.push({
      at: coverAt2,
      what: ({ store, budgets, changes }) => {
        if (!store.isJoined("box")) return;
        changes.make(coverId, "budget.edit", PERSON, () => ({ settings: budgets.settingsFor(withEditedBudget(budgets.now(), "docs", "docs", [{ kind: "workspace", workspace: "box" }], THERE)) }));
      },
    });
    if (!nearReset(coverAt2) && !nearReset(coverUndoAt2)) {
      doings.push({
        at: coverUndoAt2,
        what: ({ changes }) => {
          try {
            changes.undo(`undo-${coverId}`, coverId, PERSON);
          } catch {
            // A thread may have been labelled or moved since, or a week ended.
          }
        },
      });
      undos++;
    }
    removals++;
  }

  // A person says that Claude's limit is raised until `drop`, whether it falls then or not. They correct that, take it
  // back and say it again. Two epics say again and again what is left of them.
  const promotionTimes = [extraTime(MONDAY, MONDAY + DAY), extraTime(MONDAY + DAY, MONDAY + 2 * DAY), extraTime(MONDAY + 2 * DAY, drop), extraTime(drop, END), extraTime(drop, END)].sort((one, other) => one - other);
  /** What a person says of the promotion at each of these times, as the oracle knows it. */
  const promotionEvents: { readonly at: Seconds; readonly value: { readonly factor: number; readonly until: Seconds } | null }[] = [];
  const promotion = (id: string, at: Seconds, value: { readonly factor: number; readonly until: Seconds } | null): void => {
    promotionEvents.push({ at, value });
    doings.push({ at, what: ({ changes }) => changes.make(id, "promotion.save", PERSON, () => ({ settings: new Map([[PROMOTION("claude/7d"), value === null ? null : { ...value, account: "claude-1" }]]) })) });
  };
  promotion("promotion-1", promotionTimes[0]!, { factor: 1.6, until: drop + 7 * HOUR });
  promotion("promotion-2", promotionTimes[1]!, { factor: 1.6, until: drop });
  if (!nearReset(promotionTimes[2]!) && promotionTimes[2]! + 2 * INTERVAL < drop) {
    promotion("promotion-3", promotionTimes[2]!, null);
    const undoAt = promotionTimes[2]! + extraTime(INTERVAL, 9 * MINUTE);
    doings.push({ at: undoAt, what: ({ changes }) => {
      try {
        changes.undo("undo-promotion-3", "promotion-3", PERSON);
        if (promotionEvents.every(({ at }) => at !== undoAt)) promotionEvents.push({ at: undoAt, value: { factor: 1.6, until: drop } });
      } catch {
        // A week can have ended early.
      }
    } });
  }
  promotion("promotion-4", promotionTimes[3]!, { factor: 1.3, until: END + DAY });
  promotion("promotion-5", promotionTimes[4]!, null);
  const estimateTimes: Seconds[] = [];
  for (const owner of ["shop/one", "tools"]) {
    let left = 10 + extraRand() * 60;
    for (let at = extraTime(MONDAY, MONDAY + 1.5 * DAY); at < END; at += extraTime(HOUR, 1.5 * DAY)) {
      const [usd, when] = [left * TAKES, at];
      estimateTimes.push(when);
      doings.push({ at: when, what: ({ store }) => store.setEstimate(owner, { name: null, tasks: null, finishedTasks: 0, work: [{ provider: "claude", model: null, type: "building", usd, finished: 0 }, { provider: "claude", model: NEW, type: "review", usd: usd / 5, finished: 0 }] }, "box", when) });
      left *= extraRand();
    }
  }
  for (let made = 1; made <= 24; made++) {
    const at = extraTime(MONDAY + 3 * HOUR, END - HOUR);
    const endedAt = extraRand() < 0.3 ? null : at + extraTime(MINUTE, 9 * HOUR);
    const own = extraRand() < 0.5 ? null : conversations[Math.floor(extraRand() * conversations.length)]!;
    const owner = Object.keys(SHARES)[Math.floor(extraRand() * 4)]!;
    const limit = extraRand() < 0.8 ? CLAUDE : FABLE;
    const release: StoredRelease = { id: `release-${made}`, item: `ready-${made}`, work: { kind: "owner", owner }, to: own === null ? { owner } : { roots: [{ workspace: "box", thread: own.session, since: at + Math.floor(extraRand() * HOUR) }] }, limit, amount: 0.5 + extraRand() * 2, at, endedAt: null, hasRun: true, idleSince: null, launch: `launch-${made}`, launchNumber: 1, launches: false, hasBegun: true, isDone: false };
    doings.push({ at, what: ({ store }) => void (store === often && releases.push(release)) });
    if (endedAt !== null) doings.push({ at: endedAt, what: ({ store }) => void (store === often && releases.splice(releases.findIndex(({ id }) => id === release.id), 1, { ...release, endedAt })) });
  }
  // Enter, change, remove and undo before the next pass on some of the replays.
  const entered = extraTime(MONDAY + HOUR, MONDAY + 10 * HOUR);
  const expectedAt = extraTime(MONDAY + 12 * HOUR, MONDAY + 30 * HOUR);
  for (const [index, time] of [expectedAt, expectedAt + HOUR, null].entries()) {
    const at = entered + index * INTERVAL;
    doings.push({ at, what: ({ changes, store }) => {
      // Undo advances the shared event sequence. Undo an empty change in the control to keep those numbers comparable.
      const value = time === null ? null : { account: CLAUDE.account, week: weeks[0]!.resetsAt - WEEK, expectedAt: time, by: PERSON.name, missedAt: null };
      changes.make(`expect-${index}`, "reset.expect", PERSON, () => ({ settings: new Map(store === control.store ? [] : [[EXPECTED_RESET(poolId(CLAUDE)), value]]) }));
    } });
  }
  doings.push({ at: entered + 3 * INTERVAL, what: ({ changes, store }) => {
    changes.undo("restore-reset", "expect-2", PERSON);
    assert.equal(store.expectedResets().get(poolId(CLAUDE))?.expectedAt, store === control.store ? undefined : expectedAt + HOUR);
  } });

  const promotionsKnown = (by: Seconds): { readonly factor: number; readonly until: Seconds }[] => {
    const known = promotionEvents.filter(({ at }) => at < by).sort((one, other) => one.at - other.at);
    return known.flatMap(({ value }, index) => (value === null || (index < known.length - 1 && known[index + 1]!.at < value.until) ? [] : [value]));
  };

  const pass = async ({ pools }: Wired): Promise<void> => {
    await pools.read();
    pools.pass();
  };
  const LIMITS = [CLAUDE, FABLE, SHORT, GEMINI, OTHERS];
  const rows = (store: Store): unknown[] => [...LIMITS.map((limit) => [store.counted(limit).map(({ lent, ...one }) => ({ ...one, lent: [...lent] })), store.paidBack(limit), store.periodsOf(limit), store.settledUntil(limit)]), store.overrides()];
  const measured = ({ store, pools }: Wired) => pools.latest.pools.map(({ limit, state }) => [state, store.periodsOf(limit), store.settledUntil(limit)]);
  const reached: Reached = { overReset: 0, appeared: 0, movedBegin: 0, silentDay: 0, promotionUnread, paid: 0, overridePaid: 0, overrideGrantedLate: 0, overridePressRepeatedLate: 0, overrideWithdrawnLate: 0, overrideRanOutLate: 0, overrideStacked: 0, overrideAndReturning: 0, removals, undos, overrideEndedByRemoval: 0, overrideRestoredByUndo: 0, promotionChangedLate: 0, estimateChangedLate: 0, releasePaid: 0, releaseChangedLate: 0, foundElsewhere: 0 };
  let [openSince, chargedThen]: [Seconds, number] = [0, 0];
  const overrideEverPaid = new Set<string>();
  const overrideRanOutAt = new Map<string, Seconds>();
  const amountById = (): Map<string, number> => new Map(scheduledOverrides.filter(({ id, amount }) => id !== "" && amount !== "no-limit").map(({ id, amount }) => [id, amount as number]));

  /**
   * Plain independent expectation of override payments, returning-lender payments, and stored loans for every counted
   * interval, worked out unconditionally from the interval-end measurement, presses, lineage events, and design rules —
   * never trusting `often.paidBack`, `overridesIn`, `backIn`, or `withPaid`.
   */
  interface MeasureCache {
    beginningAt: number;
    settled: ReturnType<Store["settledUntil"]>;
    usageThrough: Seconds;
    usage: UsageIn[];
    readingsCount: number;
    readings: (Reading & { readonly known: Seconds })[];
    filledIn: number;
    removedNow: string | null;
    workspacesBy: ReturnType<Store["workspacesBy"]>;
  }
  interface OracleState {
    readonly periodKey: string;
    readonly paidByCharge: Map<string, number>;
    readonly overrideUsed: Map<string, number>;
    readonly releaseUsed: Map<string, number>;
    readonly backByBudget: Map<string, number>;
    drawn: number;
    lastInterval: Seconds | null;
  }
  const measureCache = new Map<string, MeasureCache>();
  const oracleStates = new Map<string, OracleState>();
  let removalCache: { readonly key: string | null; readonly removals: ReturnType<Store["removals"]>; readonly charges: ReturnType<Store["removedCharges"]> } | undefined;
  const cachedRemovals = () => {
    const key = often.removedNow();
    if (removalCache === undefined || key === null || removalCache.key !== key) removalCache = { key, removals: often.removals(), charges: often.removedCharges() };
    return removalCache;
  };
  const measureAtEnd = (limit: Limit, endOfIv: Seconds, settledOverride?: ReturnType<Store["settledUntil"]>): ReturnType<typeof measure> => {
    const limitKey = poolId(limit);
    const baseSettled = often.settledUntil(limit);
    const settled = settledOverride ?? baseSettled;
    const beginningAt = baseSettled.beginning?.at ?? 0;
    const filledIn = often.state("filled-in") ?? 0;
    const removedNow = often.removedNow();
    let cache = measureCache.get(limitKey);
    if (cache === undefined || cache.beginningAt !== beginningAt || cache.filledIn !== filledIn || cache.removedNow !== removedNow) {
      cache = {
        beginningAt,
        settled: baseSettled,
        usageThrough: beginningAt,
        usage: [],
        readingsCount: 0,
        readings: [],
        filledIn,
        removedNow,
        workspacesBy: often.workspacesBy(),
      };
      measureCache.set(limitKey, cache);
    }
    if (endOfIv > cache.usageThrough) {
      cache.usage.push(...often.usageOf(limit, cache.usageThrough, endOfIv));
      cache.usageThrough = endOfIv;
    }
    if (joins <= endOfIv) cache.workspacesBy = often.workspacesBy();
    // Readings can arrive out of order (Antigravity); keep the full list for this open period refreshed cheaply.
    const latestReadings = often.knownReadings(limit, beginningAt);
    if (latestReadings.length !== cache.readingsCount) {
      cache.readings = latestReadings;
      cache.readingsCount = latestReadings.length;
    }
    const knownLimits = often.limits().filter((one) => poolId(one) === limitKey || (often.knownSince(one).known ?? Infinity) < endOfIv);
    const workspaceOf = cache.workspacesBy(endOfIv);
    const rawUsage = cache.usage.filter(({ interval, named }) => interval < endOfIv && (named === undefined || named >= endOfIv));
    return measure(
      { ...limit, length: limit.length! },
      knownLimits,
      [],
      {
        ...settled,
        readings: cache.readings.filter(({ known }) => known < endOfIv),
        usage: workspaceOf === null ? rawUsage : rawUsage.map((one) => ({ ...one, workspace: workspaceOf(one) })),
        through: endOfIv,
        promotions: limit === CLAUDE ? promotionsKnown(endOfIv) : [],
      },
      endOfIv,
    );
  };

  const oracleCheck = (limit: Limit, pool: Pool | undefined, to: Seconds): void => {
    if (limit === SHORT || pool?.state?.present == null) return;
    const present = pool.state.present;
    const counted = often.counted(limit).filter((one) => one.start === present.start && one.from === present.from);
    if (counted.length === 0) return;
    const limitKey = poolId(limit);
    const periodKey = `${present.start}:${present.from}`;
    let state = oracleStates.get(limitKey);
    // Reset oracle state if a new period began or a recount rolled back earlier intervals.
    if (state === undefined || state.periodKey !== periodKey || (state.lastInterval !== null && !counted.some(({ interval }) => interval === state!.lastInterval))) {
      state = { periodKey, paidByCharge: new Map(), overrideUsed: new Map(), releaseUsed: new Map(), backByBudget: new Map(), drawn: 0, lastInterval: null };
      oracleStates.set(limitKey, state);
    }
    const startIdx = state.lastInterval === null ? 0 : counted.findIndex(({ interval }) => interval === state!.lastInterval) + 1;
    if (startIdx >= counted.length) return;

    const baseSettled = often.settledUntil(limit);
    const atTo = pool.endedAt !== null && pool.endedAt > (baseSettled.beginning?.at ?? 0) ? measureAtEnd(limit, to) : null;
    const beforeEnded = atTo?.ended.at(-1);
    const ownSettled = beforeEnded === undefined ? baseSettled : { beginning: beforeEnded.next, learned: beforeEnded.learned };
    const prevEnd = beforeEnded === undefined ? (baseSettled.beginning?.at ?? 0) : beforeEnded.period.end!;

    const allPaidRows = often.paidBack(limit);
    const division = steady.budgets.now().division;
    const reserve = reserveOn(division, limitKey);
    const chargeKey = ({ interval, client, session, model }: Pick<PaidBack, "interval" | "client" | "session" | "model">): string => JSON.stringify([interval, client, session, model]);

    for (let idx = startIdx; idx < counted.length; idx++) {
      const row = counted[idx]!;
      const iv = row.interval;
      const endOfIv = iv + INTERVAL;
      if (endOfIv > to) break;

      const measuredAtEnd = measureAtEnd(limit, endOfIv, ownSettled);
      const periodAtEnd = measuredAtEnd.ended[0]?.period ?? measuredAtEnd.state.present;
      const chargesAtEnd = periodAtEnd?.charges ?? [];

      // 1. Independent thread & lineage lookup strictly before this interval ended.
      const threadAt = (session: string | null): string | null => {
        if (session === null) return null;
        let owner: string | null = null;
        for (const ev of sessionEvents) if (ev.session === session && ev.at < endOfIv) owner = ev.thread;
        return owner;
      };
      const parentAt = (id: string): string | null => {
        let parent: string | null = null;
        for (const ev of parentEvents) if (ev.id === id && ev.at < endOfIv) parent = ev.parent;
        return parent;
      };
      const lineageAt = (threadId: string): string[] => {
        const chain = [threadId];
        for (let p = parentAt(threadId); p !== null && !chain.includes(p); p = parentAt(p)) chain.push(p);
        return chain;
      };
      const { removals: allRemovals, charges: allRemovedCharges } = cachedRemovals();
      const removalsAtEnd = allRemovals.filter((r) => r.at < endOfIv && (r.undoneAt === null || r.undoneAt >= endOfIv));
      const allowedRemovals = new Set(removalsAtEnd.map(({ change }) => change));
      const settledRemoved = new Map(
        allRemovedCharges
          .filter((one) => allowedRemovals.has(one.change))
          .map((one) => [`${one.interval}\n${one.client}\n${one.session}`, one]),
      );
      const removedOf = (c: { readonly interval: Seconds; readonly client?: string | null; readonly session: string | null }) =>
        settledRemoved.get(`${c.interval}\n${c.client ?? ""}\n${c.session ?? ""}`) ?? null;
      const inRemovalGap = (ws: string, interval: Seconds): boolean =>
        removalsAtEnd.some((r) => r.workspace === ws && interval >= r.at && (r.rejoinedAt === null || r.rejoinedAt >= endOfIv || interval < intervalAt(r.rejoinedAt)));
      const whoAt = (c: { readonly workspace: string | null; readonly client?: string | null; readonly session: string | null; readonly interval: Seconds }): { readonly workspace: string | null; readonly thread: string | null } => {
        const fixed = removedOf(c);
        if (fixed !== null) return { workspace: fixed.workspace, thread: fixed.thread };
        if (c.session === null) return { workspace: c.workspace, thread: null };
        if (c.workspace !== null) return { workspace: c.workspace, thread: c.workspace === "box" ? threadAt(c.session) : null };
        if (inRemovalGap("box", c.interval)) return { workspace: null, thread: null };
        const th = threadAt(c.session);
        return th !== null ? { workspace: "box", thread: th } : { workspace: null, thread: null };
      };
      const historyAtEnd = steady.labels.history(endOfIv);
      const budgetOfCharge = (c: { readonly workspace: string | null; readonly client?: string | null; readonly session: string | null; readonly interval: Seconds }): string => {
        const fixed = removedOf(c);
        return budgetFor(division, fixed === null ? historyAtEnd.at(whoAt(c), c.interval) : fixed.purpose, c.interval);
      };

      // 2. Step 1: independent override payment order & end rules (own before parent, older before newer, active in [grantAt, withdrawAt/removalAt), capped at remaining amount).
      const active = scheduledOverrides
        .filter((o) => {
          if (o.id === "") return false;
          if (!o.pools.some((p) => p.provider === limit.provider && p.account === limit.account && p.window === limit.window)) return false;
          if (o.grantAt < prevEnd || o.grantAt >= (periodAtEnd?.end ?? periodAtEnd?.resetsAt ?? present.resetsAt)) return false;
          if (o.grantAt >= endOfIv) return false;
          if (o.withdrawn && !(iv < o.withdrawAt! && o.withdrawAt! > o.grantAt)) return false;
          const rem = removalsAtEnd.find((r) => r.workspace === "box" && r.number > o.number);
          if (rem !== undefined && !(iv < rem.at && rem.at > o.grantAt)) return false;
          return true;
        })
        .sort((a, b) => a.number - b.number);
      const left = new Map(active.map((o) => [o.id, o.amount === "no-limit" ? Infinity : Math.max(0, o.amount - (state!.overrideUsed.get(o.id) ?? 0))]));

      const ivRawCharges = chargesAtEnd.filter((c) => c.interval === iv);
      const expectedOv: { readonly client: string | null; readonly session: string | null; readonly model: string | null; readonly allowance: string; readonly percent: number }[] = [];
      const ovByCharge = new Map<string, number>();
      const ivGrantsByThread = new Map<string, Set<string>>();
      let ovNow = 0;
      for (const c of ivRawCharges) {
        const { workspace: ws, thread: th } = whoAt(c);
        if (ws !== "box" || th === null) continue;
        let rem = c.percent;
        if (rem <= NEARLY) continue;
        for (const covered of lineageAt(th)) {
          for (const o of active) {
            if (o.thread !== covered) continue;
            const avail = left.get(o.id) ?? 0;
            if (avail <= NEARLY || rem <= NEARLY) continue;
            const part = Math.min(rem, avail);
            expectedOv.push({ client: c.client, session: c.session, model: c.model, allowance: o.id, percent: part });
            left.set(o.id, avail - part);
            state.overrideUsed.set(o.id, (state.overrideUsed.get(o.id) ?? 0) + part);
            const k = chargeKey(c);
            ovByCharge.set(k, (ovByCharge.get(k) ?? 0) + part);
            ovNow += part;
            rem -= part;
            ivGrantsByThread.getOrInsertComputed(th, () => new Set()).add(o.id);
          }
        }
      }
      const ivPaid = allPaidRows.filter(({ interval }) => interval === iv);
      const actualOv = ivPaid.filter((one) => one.kind === "override");
      assert.equal(actualOv.length, expectedOv.length, `oracle override payment count mismatch on ${limitKey} at ${iv} (seed ${seed})`);
      for (let i = 0; i < expectedOv.length; i++) {
        const [got, want] = [actualOv[i]!, expectedOv[i]!];
        assert.deepEqual([got.client, got.session, got.model, got.allowance], [want.client, want.session, want.model, want.allowance], `oracle override payment order/target mismatch on ${limitKey} at ${iv} (seed ${seed})`);
        assert.ok(Math.abs(got.percent - want.percent) < 1e-6, `oracle override payment amount mismatch on ${limitKey} at ${iv} (seed ${seed}): got ${got.percent}, want ${want.percent}`);
      }
      for (const ids of ivGrantsByThread.values()) if (ids.size >= 2) reached.overrideStacked++;

      // 2b. What ready releases pay after that: the older first, each for its owner's threads or its thread and what that started, while it is open.
      const expectedReleases: { readonly client: string | null; readonly session: string | null; readonly model: string | null; readonly allowance: string; readonly percent: number }[] = [];
      const earlierByCharge = new Map(ovByCharge);
      const openNow = releases.filter((one) => one.limit === limit && one.at < endOfIv && one.at >= prevEnd && one.at < (periodAtEnd?.end ?? periodAtEnd?.resetsAt ?? present.resetsAt) && (one.endedAt === null || one.endedAt > iv)).sort((a, b) => a.at - b.at);
      for (const c of ivRawCharges) {
        const { workspace: ws, thread: th } = whoAt(c);
        if (ws === null || th === null) continue;
        const fixed = removedOf(c);
        const owner = (fixed === null ? historyAtEnd.at(whoAt(c), c.interval) : fixed.purpose).owner;
        let rem = c.percent - (ovByCharge.get(chargeKey(c)) ?? 0);
        for (const one of openNow) {
          const covers = "owner" in one.to ? one.to.owner === owner : one.to.roots.some(({ thread: root, since }) => since < endOfIv && ws === "box" && lineageAt(th).includes(root));
          const part = Math.min(rem, one.amount - (state.releaseUsed.get(one.id) ?? 0));
          if (!covers || part <= NEARLY) continue;
          expectedReleases.push({ client: c.client, session: c.session, model: c.model, allowance: one.id, percent: part });
          state.releaseUsed.set(one.id, (state.releaseUsed.get(one.id) ?? 0) + part);
          earlierByCharge.set(chargeKey(c), (earlierByCharge.get(chargeKey(c)) ?? 0) + part);
          rem -= part;
          reached.releasePaid += part;
          if (!passes.has(endOfIv)) reached.releaseChangedLate++;
        }
      }
      const actualReleases = ivPaid.filter((one) => one.kind === "release");
      assert.deepEqual(actualReleases.map(({ client, session, model, allowance }) => [client, session, model, allowance]), expectedReleases.map(({ client, session, model, allowance }) => [client, session, model, allowance]), `oracle release payments mismatch on ${limitKey} at ${iv} (seed ${seed})`);
      for (const [i, want] of expectedReleases.entries()) assert.ok(Math.abs(actualReleases[i]!.percent - want.percent) < 1e-6, `oracle release amount mismatch on ${limitKey} at ${iv} (seed ${seed})`);

      // 3. Step 3: independent returning-lender payment calculation from the design's reserve and lending rules.
      const expectedBack: { readonly client: string | null; readonly session: string | null; readonly model: string | null; readonly budget: string; readonly percent: number }[] = [];
      const prev = idx > 0 ? counted[idx - 1]! : undefined;
      let backNow = 0;
      if (prev !== undefined) {
        const leftBefore = Math.max(0, Math.min(reserve - state.drawn, 100 - prev.used));
        const isDown = leftBefore > NEARLY && prev.used >= 100 - leftBefore - NEARLY;
        const leftAfter = Math.max(0, Math.min(reserve - (state.drawn + ovNow), 100 - (prev.used + ovNow)));
        if (isDown && leftAfter > NEARLY) {
          const earlierOrd = new Map<string, number>();
          for (const c of chargesAtEnd) {
            if (c.interval >= iv) continue;
            const b = budgetOfCharge(c);
            const paidBefore = Math.min(c.percent, state.paidByCharge.get(chargeKey(c)) ?? 0);
            earlierOrd.set(b, (earlierOrd.get(b) ?? 0) + Math.max(0, c.percent - paidBefore));
          }
          const partsBefore = new Map<string, number>();
          for (let j = 0; j < idx; j++) {
            for (const [id, part] of counted[j]!.lent) {
              const b = budgetFor(division, { owner: id });
              partsBefore.set(b, (partsBefore.get(b) ?? 0) + part);
            }
          }
          const lentBefore = new Map<string, number>();
          for (const b of inOrder(division)) {
            const share = sliceOn(division, b, limitKey);
            const ord = earlierOrd.get(b) ?? 0;
            const borrowed = ord > share + NEARLY ? ord - share : 0;
            if (borrowed <= 0) continue;
            let otherParts = 0;
            for (const [lender, part] of partsBefore) if (lender !== b && part > 0) otherParts += part;
            if (otherParts <= 0) continue;
            for (const [lender, part] of partsBefore) if (lender !== b && part > 0) lentBefore.set(lender, (lentBefore.get(lender) ?? 0) + (borrowed * part) / otherParts);
          }
          const chargedByBudget = new Map<string, number>();
          const remByCharge = new Map<string, number>();
          for (const c of ivRawCharges) {
            const rem = Math.max(0, c.percent - Math.min(c.percent, earlierByCharge.get(chargeKey(c)) ?? 0));
            remByCharge.set(chargeKey(c), rem);
            const b = budgetOfCharge(c);
            chargedByBudget.set(b, (chargedByBudget.get(b) ?? 0) + rem);
          }
          const wants = new Map<string, number>();
          let totalWants = 0;
          for (const [b, charged] of chargedByBudget) {
            const share = sliceOn(division, b, limitKey);
            const ord = earlierOrd.get(b) ?? 0;
            const hadBack = state.backByBudget.get(b) ?? 0;
            const entitled = Math.max(0, Math.min((lentBefore.get(b) ?? 0) - hadBack, share - ord - hadBack));
            const w = Math.min(charged, entitled);
            wants.set(b, w);
            totalWants += w;
          }
          const scale = totalWants > 0 ? Math.min(1, leftAfter / totalWants) : 0;
          for (const c of ivRawCharges) {
            const b = budgetOfCharge(c);
            const charged = chargedByBudget.get(b) ?? 0;
            const rem = remByCharge.get(chargeKey(c)) ?? 0;
            const part = charged > 0 ? ((wants.get(b) ?? 0) * scale * rem) / charged : 0;
            if (part > 0) {
              expectedBack.push({ client: c.client, session: c.session, model: c.model, budget: b, percent: part });
              state.backByBudget.set(b, (state.backByBudget.get(b) ?? 0) + part);
              backNow += part;
              if ((ovByCharge.get(chargeKey(c)) ?? 0) > 0) reached.overrideAndReturning++;
            }
          }
        }
      }
      const actualBack = ivPaid.filter((one) => one.kind === "returning");
      assert.equal(actualBack.length, expectedBack.length, `oracle returning-lender payment count mismatch on ${limitKey} at ${iv} (seed ${seed})`);
      for (let i = 0; i < expectedBack.length; i++) {
        const [got, want] = [actualBack[i]!, expectedBack[i]!];
        assert.deepEqual([got.client, got.session, got.model, got.budget], [want.client, want.session, want.model, want.budget], `oracle returning-lender target mismatch on ${limitKey} at ${iv} (seed ${seed})`);
        assert.ok(Math.abs(got.percent - want.percent) < 1e-6, `oracle returning-lender payment mismatch on ${limitKey} at ${iv} (seed ${seed}): got ${got.percent}, want ${want.percent}`);
      }

      // Update oracle's own cumulative payments and reserve draw (never trusting `often.paidBack`).
      for (const one of [...expectedOv, ...expectedReleases]) {
        const k = chargeKey({ interval: iv, ...one });
        state.paidByCharge.set(k, (state.paidByCharge.get(k) ?? 0) + one.percent);
      }
      for (const one of expectedBack) {
        const k = chargeKey({ interval: iv, ...one });
        state.paidByCharge.set(k, (state.paidByCharge.get(k) ?? 0) + one.percent);
      }
      state.drawn += ovNow + backNow;
      state.lastInterval = iv;

      // 4. Independent sum-of-payments check: stored loans match ordinary use computed solely from oracle payments.
      const ordinaryByBudget = new Map<string, number>();
      for (const c of chargesAtEnd) {
        const paidTotal = Math.min(c.percent, state.paidByCharge.get(chargeKey(c)) ?? 0);
        const b = budgetOfCharge(c);
        ordinaryByBudget.set(b, (ordinaryByBudget.get(b) ?? 0) + Math.max(0, c.percent - paidTotal));
      }
      let expectedLoans = 0;
      for (const b of inOrder(division)) {
        const share = sliceOn(division, b, limitKey);
        const ord = ordinaryByBudget.get(b) ?? 0;
        if (ord > share + NEARLY) expectedLoans += ord - share;
      }
      assert.ok(Math.abs(row.loans - expectedLoans) < 1e-5, `oracle stored loans mismatch on ${limitKey} at ${iv} (seed ${seed}): got ${row.loans}, want ${expectedLoans}`);
    }

    // 5. Verify display `pool.charges` `paid` field also sums all oracle-verified payments for the open period.
    for (const c of pool.charges) {
      if (c.interval > (state.lastInterval ?? -Infinity)) continue;
      const paidTotal = Math.min(c.percent, state.paidByCharge.get(chargeKey(c)) ?? 0);
      assert.ok(Math.abs((c.paid ?? 0) - paidTotal) < 1e-6, `oracle charge.paid sum mismatch on ${limitKey} at ${c.interval} (seed ${seed}): got ${c.paid ?? 0}, want ${paidTotal}`);
    }
  };
  for (const broam of [steady, rare, again, control]) await pass(broam);
  const begins = new Map(LIMITS.map((limit) => [limit, new Set<Seconds>()]));
  doings.sort((one, other) => one.at - other.at);
  let done = 0;
  const until = (at: Seconds): void => {
    for (; done < doings.length && doings[done]!.at <= at; done++) {
      now = Math.max(MONDAY, doings[done]!.at);
      all(doings[done]!.what);
    }
    now = at;
  };
  for (let to = MONDAY + INTERVAL; to <= END; to += INTERVAL) {
    if (oneIn(15)) {
      until(to - 2 * MINUTE);
      await pass(steady);
    }
    until(to + 20);
    await pass(steady);
    // Run the independent oracle on every newly counted interval and track override coverage before settlement clears open-week rows.
    const poolsById = new Map(steady.pools.latest.pools.map((p) => [p.id, p]));
    const finite = amountById();
    const present = poolsById.get("claude/7d")?.state?.present;
    const chargedNow = present?.charges.reduce((sum, { percent }) => sum + percent, 0) ?? 0;
    if (present?.start === openSince && chargedNow < chargedThen - 0.5 && present.outside! > 1) reached.foundElsewhere++;
    [openSince, chargedThen] = [present?.start ?? 0, chargedNow];
    for (const limit of LIMITS) {
      oracleCheck(limit, poolsById.get(poolId(limit)), to);
      const sums = new Map<string, number>();
      for (const row of often.paidBack(limit)) {
        if (row.kind !== "override" || row.allowance === null) continue;
        overrideEverPaid.add(row.allowance);
        const total = (sums.get(row.allowance) ?? 0) + row.percent;
        sums.set(row.allowance, total);
        const cap = finite.get(row.allowance);
        if (cap !== undefined && total >= cap - NEARLY && !overrideRanOutAt.has(row.allowance)) overrideRanOutAt.set(row.allowance, row.interval);
      }
    }
    if (to % HOUR === 0) for (const [limit, starts] of begins) for (const { start } of often.counted(limit).slice(-1)) starts.add(start);
    if (!passes.has(to)) continue;
    const before = LIMITS.map((limit) => ({ settled: seldom.periodsOf(limit).length, isKnown: seldom.limits().some(({ window }) => window === limit.window) }));
    await pass(rare);
    await pass(control);
    if (oneIn(2)) again = newOn(restarted);
    await pass(again);
    for (const [index, limit] of LIMITS.entries()) {
      const isCounted = seldom.counted(limit).length > 0;
      if (isCounted && limit !== SHORT && seldom.periodsOf(limit).length > before[index]!.settled) reached.overReset++;
      if (isCounted && !before[index]!.isKnown) reached.appeared++;
    }
    // What was the same after the last pass can only differ once some were left out.
    const hasLeftOut = !passes.has(to - INTERVAL);
    if (!hasLeftOut && to < END) continue;
    const at = `seed ${seed}, ${((to - MONDAY) / DAY).toFixed(3)} days in`;
    assert.deepEqual(measured(rare), measured(control), `same measurement without announcements: ${at}`);
    assert.deepEqual(rows(seldom), rows(often), `with passes left out: ${at}`);
    assert.deepEqual(rows(restarted), rows(often), `with restarts: ${at}`);
    // And so is everything that follows from it, which takes long to compare.
    if (!oneIn(4) && to < END) continue;
    assert.deepEqual(workedOut(rare), workedOut(steady), `what follows, with passes left out: ${at}`);
    assert.deepEqual(workedOut(again), workedOut(steady), `what follows, with restarts: ${at}`);
  }
  for (const [limit, starts] of begins) {
    const periods = often.periodsOf(limit);
    const known = new Set([...periods.map(({ start }) => start), ...often.counted(limit).map(({ start }) => start)]);
    reached.movedBegin += [...starts].filter((start) => !known.has(start)).length;
    reached.paid += [...periods.flatMap(({ charges }) => charges.map(({ paid = 0 }) => paid)), ...often.paidBack(limit).map(({ percent }) => percent)].reduce((sum, one) => sum + one, 0);
    reached.overridePaid += often.paidBack(limit).filter(({ kind }) => kind === "override").reduce((sum, { percent }) => sum + percent, 0);
  }
  reached.overridePaid += often.overrides().flatMap(({ pools }) => pools.map(({ settledUsed }) => settledUsed ?? 0)).reduce((sum, one) => sum + one, 0);
  const isCountedLate = (at: Seconds): boolean => !passes.has(intervalAt(at) + INTERVAL);
  reached.promotionChangedLate = promotionEvents.filter(({ at }) => isCountedLate(at)).length;
  reached.estimateChangedLate = estimateTimes.filter(isCountedLate).length;
  const finalRemovals = often.removals();
  for (const one of scheduledOverrides) {
    if (one.id === "") continue;
    if (overrideEverPaid.has(one.id) && isCountedLate(one.grantAt)) reached.overrideGrantedLate++;
    if (one.repeatAt !== null && one.repeatAt > one.grantAt && isCountedLate(one.repeatAt)) reached.overridePressRepeatedLate++;
    if (one.withdrawn && overrideEverPaid.has(one.id) && isCountedLate(one.withdrawAt!)) reached.overrideWithdrawnLate++;
    const ranOut = overrideRanOutAt.get(one.id);
    if (ranOut !== undefined && !passes.has(ranOut + INTERVAL)) reached.overrideRanOutLate++;
    if (finalRemovals.some((r) => r.workspace === "box" && r.number > one.number && r.undoneNumber === null)) reached.overrideEndedByRemoval++;
    if (finalRemovals.some((r) => r.workspace === "box" && r.number > one.number && r.undoneNumber !== null)) reached.overrideRestoredByUndo++;
  }
  reached.silentDay = resets.filter((reset) => outages.some(({ from, to }) => from <= reset && to > reset + DAY)).length;
  return reached;
}

const SEEDS = process.env["SEEDS"];
const all: Reached[] = [];
for (const seed of (SEEDS ?? "585,646").split(",").map(Number)) {
  test(`random weeks are written down the same with every pass and with some left out ${seed}`, async () => {
    const reached = await play(seed);
    all.push(reached);
    if (SEEDS !== undefined) console.log(`seed ${seed}: ${JSON.stringify(reached)}`);
  });
}

test("these weeks have everything that can come between two passes", { skip: SEEDS !== undefined }, () => {
  for (const state of ["overReset", "appeared", "movedBegin", "silentDay", "promotionUnread", "paid", "overridePaid", "overrideGrantedLate", "overridePressRepeatedLate", "overrideWithdrawnLate", "overrideRanOutLate", "overrideStacked", "overrideAndReturning", "removals", "undos", "overrideEndedByRemoval", "overrideRestoredByUndo", "promotionChangedLate", "estimateChangedLate", "releasePaid", "releaseChangedLate", "foundElsewhere"] as const) assert.ok(all.reduce((sum, one) => sum + one[state], 0) >= 1, state);
});
