import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { divisionView } from "../src/api/division.ts";
import { isSound, Refused, withEditedBudget, withNewBudget, withoutWorkspace, type Budgeting, type There } from "../src/budgets/budgets.ts";
import { budgetFor, UNASSIGNED } from "../src/budgets/division.ts";
import type { Going, GoingClaim } from "../src/decisions/standing.ts";
import type { Source } from "../src/interface/http-api.generated.ts";
import { sourceKey } from "../src/labels/labels.ts";
import { measure } from "../src/pools/measure.ts";
import { DAY, HOUR, INTERVAL, intervalAt, MINUTE, poolId, WEEK, type Limit, type Seconds, type Usage } from "../src/pools/types.ts";
import { Store, WORKSPACE_HELD, WORKSPACE_REMOVED, type Person } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
import { Claims } from "../src/turns/claims.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired } from "./wired.ts";

// Random multi-week sequences of removing workspaces, joining again (including pending joins), undoing,
// changing covers, use by registered and unregistered keys, and runs on a loan, over multiple weeks with resets.
// Every open and settled charge is compared against a plain independent record kept by the test itself.

const END = MONDAY + 13 * DAY;
const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;
const POOL = poolId(LIMIT);
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const WORKSPACES = ["w1", "w2", "w3"] as const;
const REGISTERED_KEYS = ["agents/k1", "agents/k2", "agents/k3", "agents/k4"] as const;
const UNREGISTERED_KEY = "agents/unreg";
const PROJECTS = ["shop", "docs"] as const;
const BUDGETS = ["storefront", "billing", "ops"] as const;

type WorkspaceId = (typeof WORKSPACES)[number];
type Random = () => number;

interface ThreadSpec {
  readonly workspace: WorkspaceId;
  readonly id: string;
  readonly project: (typeof PROJECTS)[number];
  readonly session: string;
}

const THREADS: readonly ThreadSpec[] = WORKSPACES.flatMap((workspace) =>
  PROJECTS.map((project) => ({ workspace, id: `${workspace}-${project}`, project, session: `s-${workspace}-${project}` })),
);
const BY_SESSION = new Map(THREADS.map((thread) => [thread.session, thread]));

const ALL_SOURCES: readonly Source[] = [
  ...WORKSPACES.map((workspace): Source => ({ kind: "workspace", workspace })),
  ...WORKSPACES.flatMap((workspace) => PROJECTS.map((project): Source => ({ kind: "project", workspace, project }))),
];

/** Plain independent record of key ownership, workspace spans, cover/label/removal events, and undo history. */
class PlainOracle {
  readonly keySpans: { readonly client: string; readonly workspace: WorkspaceId; readonly since: Seconds; until: Seconds | null }[] = [];
  readonly wsSpans: { readonly workspace: WorkspaceId; readonly since: Seconds; until: Seconds | null }[] = [];
  readonly events: (
    | { readonly at: Seconds; readonly kind: "covered"; readonly source: string; readonly budget: string | null; readonly isWhole: boolean; readonly change: string | null; undoneAt: Seconds | null }
    | { readonly at: Seconds; readonly kind: "said"; readonly workspace: WorkspaceId; readonly thread: string; readonly owner: string | null; undoneAt: Seconds | null }
    | { readonly at: Seconds; readonly kind: "removed"; readonly workspace: WorkspaceId; readonly change: string; undoneAt: Seconds | null }
  )[] = [];

  join(workspace: WorkspaceId, clients: readonly string[], at: Seconds, isFirst: boolean): void {
    if (isFirst) this.wsSpans.push({ workspace, since: at, until: null });
    this.giveKeys(workspace, clients, at);
  }

  giveKeys(workspace: WorkspaceId, clients: readonly string[], at: Seconds): void {
    for (const span of this.keySpans) if (span.workspace === workspace && span.until === null && !clients.includes(span.client)) span.until = at;
    for (const client of clients) {
      if (this.keySpans.some((span) => span.client === client && span.workspace === workspace && span.until === null)) continue;
      this.keySpans.push({ client, workspace, since: at, until: null });
    }
  }

  remove(workspace: WorkspaceId, at: Seconds, change: string, coversAfter: Budgeting["covers"]): void {
    for (const span of this.keySpans) if (span.workspace === workspace && span.until === null) span.until = at;
    for (const span of this.wsSpans) if (span.workspace === workspace && span.until === null) span.until = at;
    this.events.push({ at, kind: "removed", workspace, change, undoneAt: null });
    this.recordCovers(at, coversAfter, change, false);
  }

  undoRemove(workspace: WorkspaceId, removedAt: Seconds, clients: readonly string[], change: string, undoneAt: Seconds): void {
    const lastWs = this.wsSpans.findLast((span) => span.workspace === workspace && span.until === removedAt);
    if (lastWs !== undefined) lastWs.until = null;
    for (const client of clients) {
      const lastKey = this.keySpans.findLast((span) => span.workspace === workspace && span.client === client && span.until === removedAt);
      if (lastKey !== undefined) lastKey.until = null;
    }
    this.undoChange(change, undoneAt);
  }

  undoChange(change: string, undoneAt: Seconds): void {
    for (const event of this.events) if ("change" in event && event.change === change && event.undoneAt === null) event.undoneAt = undoneAt;
  }

  recordCovers(at: Seconds, covers: Budgeting["covers"], change: string | null, isWhole: boolean): void {
    const current = new Map<string, string | null>();
    for (const event of this.events) if (event.kind === "covered" && event.undoneAt === null) current.set(event.source, event.budget);
    for (const source of ALL_SOURCES.map(sourceKey)) {
      const next = covers.get(source) ?? null;
      if ((current.get(source) ?? null) !== next) this.events.push({ at, kind: "covered", source, budget: next, isWhole, change, undoneAt: null });
    }
  }

  say(at: Seconds, workspace: WorkspaceId, thread: string, owner: string | null): void {
    this.events.push({ at, kind: "said", workspace, thread, owner, undoneAt: null });
  }

  /** Who owned `client` at `interval` as of `asOf`, following Broam's key-ownership rule. */
  keyOwnerAt(client: string, interval: Seconds, asOf: Seconds): WorkspaceId | null {
    const candidates = this.keySpans.filter((span) => span.client === client && span.since < asOf && (span.until === null || span.until > interval));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.since <= interval) - Number(a.since <= interval) || a.since - b.since);
    const chosen = candidates[0]!.workspace;
    // If a removal of `chosen` stood at `asOf` (not yet undone), intervals from that removal onward are unjoined.
    if (this.events.some((event) => event.kind === "removed" && event.workspace === chosen && event.at < asOf && event.undoneAt !== null && event.undoneAt >= asOf && interval >= event.at)) return null;
    return chosen;
  }

  /** Whether `workspace` was joined at `interval` as of `asOf` (for unregistered-key fallback). */
  wasJoinedAt(workspace: WorkspaceId, interval: Seconds, asOf: Seconds): boolean {
    if (this.events.some((event) => event.kind === "removed" && event.workspace === workspace && event.at < asOf && event.undoneAt !== null && event.undoneAt >= asOf && interval >= event.at)) return false;
    const spans = this.wsSpans.filter((span) => span.workspace === workspace && span.since < asOf);
    if (spans.length === 0) return false;
    if (interval < spans[0]!.since) return spans[0]!.until === null || interval < spans[0]!.until;
    return spans.some(({ since, until }) => intervalAt(since) <= interval && (until === null || interval < until));
  }

  /** Computes an evaluator for `end` once so checking hundreds of charges is fast. */
  evaluator(end: Seconds): (client: string, session: string, interval: Seconds) => { readonly workspace: WorkspaceId | null; readonly thread: string | null; readonly owner: string | null } {
    const active = this.events.filter((event) => event.at < end && (event.undoneAt === null || event.undoneAt >= end));
    const times: Seconds[] = [];
    for (const event of active) times.push(Math.max(event.at, times.at(-1) ?? 0));
    const freeCache = new Map<string, boolean>();
    const isFree = (workspace: WorkspaceId, thread: string, project: (typeof PROJECTS)[number], firstIdx: number): boolean => {
      const k = `${workspace}\n${thread}\n${firstIdx}`;
      let cached = freeCache.get(k);
      if (cached === undefined) {
        cached = active.slice(0, firstIdx).every((_, idx) => this.#ownerAtIndex(active, workspace, thread, project, idx + 1) === null);
        freeCache.set(k, cached);
      }
      return cached;
    };
    const purposeCache = new Map<string, string | null>();
    const ownerAt = (workspace: WorkspaceId, thread: string | null, project: (typeof PROJECTS)[number], interval: Seconds): string | null => {
      const cutIdx = active.findIndex((event) => event.kind === "removed" && event.workspace === workspace && interval < event.at);
      const cut = cutIdx === -1 ? active.length : cutIdx;
      let knownCount = 0;
      while (knownCount < cut && intervalAt(times[knownCount]!) <= interval) knownCount++;
      const k = `${workspace}\n${thread}\n${cut}\n${knownCount}`;
      if (purposeCache.has(k)) return purposeCache.get(k)!;
      let owner: string | null = null;
      if (thread !== null) {
        const saidEvents = active.slice(0, cut).map((event, idx) => ({ event, idx })).filter(({ event }) => event.kind === "said" && event.workspace === workspace && event.thread === thread);
        const first = saidEvents.find(({ event }) => event.kind === "said" && event.owner !== null);
        if (first !== undefined) {
          if (first.idx < knownCount) {
            owner = (saidEvents.findLast(({ idx }) => idx < knownCount)!.event as { owner: string | null }).owner;
          } else if (isFree(workspace, thread, project, first.idx)) {
            owner = (first.event as { owner: string | null }).owner;
          }
        }
      }
      if (owner === null) {
        const sources = thread === null ? [sourceKey({ kind: "workspace", workspace })] : [sourceKey({ kind: "project", workspace, project }), sourceKey({ kind: "workspace", workspace })];
        for (const source of sources) {
          const covered = active.slice(0, cut).findLast((event, idx) => event.kind === "covered" && event.source === source && (event.isWhole || idx < knownCount)) as { budget: string | null } | undefined;
          if (covered?.budget != null) {
            owner = covered.budget;
            break;
          }
        }
      }
      purposeCache.set(k, owner);
      return owner;
    };
    return (client, session, interval) => {
      const known = BY_SESSION.get(session)!;
      const byKey = this.keyOwnerAt(client, interval, end);
      let workspace: WorkspaceId | null = byKey;
      let thread: string | null = null;
      if (byKey !== null) {
        if (known.workspace === byKey) thread = known.id;
      } else if (this.wasJoinedAt(known.workspace, interval, end)) {
        workspace = known.workspace;
        thread = known.id;
      }
      if (workspace === null) return { workspace: null, thread: null, owner: null };
      return { workspace, thread, owner: ownerAt(workspace, thread, known.project, interval) };
    };
  }

  #ownerAtIndex(active: PlainOracle["events"], workspace: WorkspaceId, thread: string, project: (typeof PROJECTS)[number], count: number): string | null {
    const lastSaid = active.slice(0, count).findLast((event) => event.kind === "said" && event.workspace === workspace && event.thread === thread) as { owner: string | null } | undefined;
    if (lastSaid?.owner != null) return lastSaid.owner;
    for (const source of [sourceKey({ kind: "project", workspace, project }), sourceKey({ kind: "workspace", workspace })]) {
      const covered = active.slice(0, count).findLast((event) => event.kind === "covered" && event.source === source) as { budget: string | null } | undefined;
      if (covered?.budget != null) return covered.budget;
    }
    return null;
  }
}

interface PendingJoin {
  readonly workspace: WorkspaceId;
  readonly token: string;
  readonly clients: readonly string[];
}

interface Undoable {
  readonly id: string;
  readonly action: "workspace.remove" | "budget.edit";
  readonly at: Seconds;
  readonly workspace?: WorkspaceId;
  readonly clients?: readonly string[];
}

async function play(seed: number): Promise<Record<string, number>> {
  let state = seed * 7919 + 101;
  const random: Random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;

  // Three weeks with two resets (including an early reset), so two weeks settle and the third stays open.
  const resets = [MONDAY - 2 * DAY, MONDAY + 5 * DAY, MONDAY + 10 * DAY + 3 * HOUR, MONDAY + 17 * DAY + 2 * HOUR];
  const usageByInterval = new Map<Seconds, Usage[]>();
  for (let start = MONDAY; start < END; start += INTERVAL) {
    const isReset = resets.some((reset) => start <= reset && reset < start + INTERVAL);
    const items: Usage[] = [];
    for (const thread of THREADS) {
      if (!isReset && random() >= 0.35) continue;
      // Mix registered keys (usually its own, occasionally another's) and the unregistered key!
      const defaultKey = REGISTERED_KEYS[WORKSPACES.indexOf(thread.workspace)]!;
      const client = random() < 0.25 ? UNREGISTERED_KEY : random() < 0.85 ? defaultKey : oneOf(REGISTERED_KEYS);
      items.push(used(thread.session, 0.3 + random() * 0.9, { client, model: "claude-opus-5-6" }));
    }
    usageByInterval.set(start, items);
  }
  const story: Told = told({ from: MONDAY, to: END, weeks: resets.map((start) => ({ start })), work: (start) => usageByInterval.get(start) ?? [], outside: () => 0, takes: () => 18 });

  let now = MONDAY + 2 * HOUR;
  const store = new Store(null);
  const turnStore = new TurnStore(null);
  const claims = new Claims({ store: turnStore, through: () => store.state("intervals-to") ?? now, now: () => now });
  const runningRuns = new Set<string>();
  const heldWorkspaces = new Map<WorkspaceId, string>();
  const going = (): Going => {
    const joined = new Set(store.workspaces().map(({ id }) => id));
    const held = [...heldWorkspaces.entries()].filter(([ws]) => joined.has(ws)).map(([workspace, thread]) => ({ workspace, thread, provider: "claude" as const, model: "claude-opus-5-6", goesOn: true }));
    const live: GoingClaim[] = claims.live().filter(({ workspace }) => joined.has(workspace)).map((claim) => ({ ...claim, isRunning: claim.run !== null && runningRuns.has(`${claim.workspace}:${claim.run}`) }));
    return { held, claims: live };
  };

  const { budgets, labels, pools, standings, changes } = wired(store, asXolotl(new Map([[LIMIT, story]]), () => now), () => now, going);
  const oracle = new PlainOracle();
  const pending = new Map<WorkspaceId, PendingJoin[]>();
  const activeTokens = new Map<WorkspaceId, string[]>();
  const undoable: Undoable[] = [];
  let seq = 0;
  const counts: Record<string, number> = { remove: 0, rejoin: 0, pendingJoin: 0, activatePending: 0, undoOk: 0, undoRefused: 0, coverEdit: 0, label: 0, loanClaim: 0, loanRemoved: 0 };

  // Initial join for all 3 workspaces, threads, sessions, and 3 budgets with shares that leave room to borrow.
  for (const [index, workspace] of WORKSPACES.entries()) {
    const client = REGISTERED_KEYS[index]!;
    const token = `tok-init-${workspace}`;
    store.join({ workspace, name: workspace, address: `http://${workspace}`, clients: [client], token, session: `sess-${token}` }, now);
    oracle.join(workspace, [client], now, true);
    activeTokens.set(workspace, [token]);
    const ownThreads = THREADS.filter((t) => t.workspace === workspace);
    store.saveThreads(ownThreads.map((t) => ({ workspace, id: t.id, project: t.project, title: t.id, parent: null, group: null, latestRun: "init", latestRunAt: now })));
    for (const t of ownThreads) store.saveSessions(workspace, t.id, "init", [t.session], now);
  }
  labels.follow();

  const there = (): There => ({
    pools: new Map([[POOL, "Claude"]]),
    sources: new Set([
      ...store.workspaces().map(({ id }) => sourceKey({ kind: "workspace", workspace: id })),
      ...store.projects().map(({ workspace, id }) => sourceKey({ kind: "project", workspace, project: id })),
      ...store.workspaces().flatMap(({ id }) => PROJECTS.map((project) => sourceKey({ kind: "project", workspace: id, project }))),
    ]),
  });

  const initialCovers: Record<(typeof BUDGETS)[number], Source[]> = {
    storefront: [{ kind: "workspace", workspace: "w1" }],
    billing: [{ kind: "workspace", workspace: "w2" }],
    ops: [{ kind: "project", workspace: "w3", project: "shop" }],
  };
  for (const budget of BUDGETS) {
    const id = `init-${budget}`;
    changes.make(id, "budget.add", PERSON, () => ({ settings: budgets.settingsFor(withNewBudget(budgets.now(), { name: budget, owner: budget, product: null, share: 20, covers: initialCovers[budget] }, there())), setsLimit: true }));
    oracle.recordCovers(now, budgets.now().covers, id, true);
  }

  let raw: ReturnType<typeof measure>;
  const measureNow = (): ReturnType<typeof measure> => (raw = measure(LIMIT, [LIMIT], [], { beginning: null, learned: null, readings: store.readingsOf(LIMIT), usage: store.usageOf(LIMIT, 0), through: store.state("intervals-to")! }, now));

  /** Checks all invariants: oracle match (open + settled), key uniqueness, and no leftovers of removed workspaces. */
  const check = (context: string, checkSettled = false): void => {
    standings.refresh();
    const { division, covers } = budgets.now();
    assert.ok(isSound({ division, covers }), `sound: ${context}`);
    const joined = store.workspaces();
    const joinedIds = new Set(joined.map(({ id }) => id));

    // 1. Every active key AND every key reserved by a pending join belongs to at most one joined server.
    const seenKeys = new Map<string, string>();
    for (const ws of joined) {
      const own = new Set([...ws.clients, ...(pending.get(ws.id as WorkspaceId) ?? []).flatMap((p) => p.clients)]);
      for (const key of own) {
        assert.equal(seenKeys.get(key), undefined, `duplicate key ${key} on ${ws.id} and ${seenKeys.get(key)} (${context})`);
        seenKeys.set(key, ws.id);
      }
    }

    // 2. Nothing of any removed workspace is left behind.
    for (const ws of WORKSPACES) {
      if (joinedIds.has(ws)) continue;
      for (const tok of activeTokens.get(ws) ?? []) assert.equal(store.isKnown(tok), null, `token ${tok} still accepted for removed ${ws} (${context})`);
      for (const key of covers.keys()) {
        assert.ok(!key.includes(`"${ws}"`), `cover ${key} still references removed ${ws} (${context})`);
      }
      assert.equal(turnStore.claims().some((c) => c.workspace === ws), false, `turnStore claim left for removed ${ws} (${context})`);
      assert.equal(standings.now.claims.some((c) => c.workspace === ws), false, `standing claim left for removed ${ws} (${context})`);
      for (const borrower of standings.now.borrowers.values()) {
        assert.equal(borrower.usedBy?.[ws], undefined, `borrower usedBy left for removed ${ws} (${context})`);
      }
    }

    // 3. Open period and settled periods match the plain oracle charge-for-charge!
    const poolNow = standings.now.pools.get(POOL)!;
    const view = divisionView({ now, corrections: [], standing: standings.now, covers });
    const shown = view.pools[0]!;
    const tenths = (percents: readonly number[]): number => percents.reduce((sum, one) => sum + Math.round(one * 10), 0);
    assert.equal(tenths([...view.budgets.map((b) => b.pools[0]!.own.used), shown.outside ?? 0, shown["before-measuring"], shown["not-divided"]]), tenths([shown.used ?? 0]), `tenths sum: ${context}`);

    if (raw.state.present !== null) {
      const evalOpen = oracle.evaluator(Infinity);
      const expected = new Map<string, number>();
      for (const charge of raw.state.present.charges) {
        const { owner } = evalOpen(charge.client!, charge.session!, charge.interval);
        const budget = budgetFor(division, owner);
        expected.set(budget, (expected.get(budget) ?? 0) + charge.percent);
      }
      for (const [budget, slice] of poolNow.slices) {
        if (Math.abs(slice.used - (expected.get(budget) ?? 0)) > 0.0005) {
          const diffs = raw.state.present.charges.flatMap((c) => {
            const b = budgetFor(division, standings.now.workOf(c).purpose.owner);
            const o = budgetFor(division, evalOpen(c.client!, c.session!, c.interval).owner);
            return b === o ? [] : [{ c, b, o, broamWho: standings.now.workOf(c), oracleWho: evalOpen(c.client!, c.session!, c.interval) }];
          });
          assert.fail(`${context} counts=${JSON.stringify(counts)} budget=${budget}: actual=${slice.used} expected=${expected.get(budget) ?? 0} diffs=${JSON.stringify(diffs.slice(0, 3))}`);
        }
      }
    }

    if (!checkSettled) return;
    for (const settled of store.periodsOf(LIMIT)) {
      const rawEnded = raw.ended.find((one) => one.period.end === settled.end)!.period;
      const evalEnd = oracle.evaluator(settled.end!);
      const expected = new Map<string, number>();
      for (const charge of rawEnded.charges) {
        const { owner } = evalEnd(charge.client!, charge.session!, charge.interval);
        const budget = budgetFor(division, owner);
        expected.set(budget, (expected.get(budget) ?? 0) + charge.percent);
      }
      const actual = new Map<string, number>();
      for (const charge of settled.charges) {
        const budget = budgetFor(division, charge.owner);
        actual.set(budget, (actual.get(budget) ?? 0) + charge.percent);
      }
      for (const budget of new Set([...expected.keys(), ...actual.keys()])) {
        close(actual.get(budget) ?? 0, expected.get(budget) ?? 0, 0.0005);
      }
    }
  };

  const act = (): void => {
    const joined = store.workspaces().map(({ id }) => id as WorkspaceId);
    const removed = WORKSPACES.filter((ws) => !joined.includes(ws));
    const op = oneOf(["remove", "rejoin", "pendingJoin", "activatePending", "undo", "undo", "coverEdit", "coverEdit", "label", "loanClaim"]);

    if (op === "remove" && joined.length > 0) {
      const ws = oneOf(joined);
      const found = store.workspaces().find(({ id }) => id === ws)!;
      const id = `rem-${++seq}`;
      const hadClaim = turnStore.claims().some((c) => c.workspace === ws);
      changes.make(id, "workspace.remove", PERSON, () => {
        const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), ws));
        settings.set(WORKSPACE_REMOVED(ws), { at: now, clients: found.clients });
        settings.set(WORKSPACE_HELD(ws), null);
        return { settings };
      });
      // Rule B: immediately drop claims and running state for the removed workspace.
      claims.remove(ws);
      heldWorkspaces.delete(ws);
      for (const key of [...runningRuns]) if (key.startsWith(`${ws}:`)) runningRuns.delete(key);
      oracle.remove(ws, now, id, budgets.now().covers);
      undoable.push({ id, action: "workspace.remove", at: now, workspace: ws, clients: found.clients });
      counts["remove"]!++;
      if (hadClaim) counts["loanRemoved"]!++;
    } else if (op === "rejoin" && removed.length > 0) {
      const ws = oneOf(removed);
      const key = oneOf(REGISTERED_KEYS);
      if (store.ownerOf([key], ws) !== null) return;
      const token = `tok-${++seq}`;
      store.join({ workspace: ws, name: ws, address: `http://${ws}`, clients: [key], token, session: `sess-${token}` }, now);
      oracle.join(ws, [key], now, true);
      pending.delete(ws);
      activeTokens.set(ws, [token]);
      // Re-learn threads as T3 Code reports snapshot on reconnect.
      const ownThreads = THREADS.filter((t) => t.workspace === ws);
      store.saveThreads(ownThreads.map((t) => ({ workspace: ws, id: t.id, project: t.project, title: t.id, parent: null, group: null, latestRun: `r-${seq}`, latestRunAt: now })));
      for (const t of ownThreads) store.saveSessions(ws, t.id, `r-${seq}`, [t.session], now);
      labels.follow();
      pools.pass();
      measureNow();
      counts["rejoin"]!++;
    } else if (op === "pendingJoin" && joined.length > 0) {
      const ws = oneOf(joined);
      const key = oneOf(REGISTERED_KEYS);
      if (store.ownerOf([key], ws) !== null) return;
      const token = `tok-${++seq}`;
      store.join({ workspace: ws, name: ws, address: `http://${ws}`, clients: [key], token, session: `sess-${token}` }, now);
      pending.getOrInsertComputed(ws, () => []).push({ workspace: ws, token, clients: [key] });
      activeTokens.getOrInsertComputed(ws, () => []).push(token);
      counts["pendingJoin"]!++;
    } else if (op === "activatePending" && joined.length > 0) {
      const ws = oneOf(joined);
      const list = pending.get(ws);
      if (list === undefined || list.length === 0) return;
      const next = list.shift()!;
      const usedTok = store.workspaceOf(next.token, now);
      if (usedTok?.isNew) {
        oracle.giveKeys(ws, next.clients, now);
        pools.pass();
        measureNow();
        counts["activatePending"]!++;
      }
    } else if (op === "undo" && undoable.length > 0) {
      const idx = random() < 0.7 ? undoable.length - 1 : Math.max(0, undoable.length - 2);
      const target = undoable[idx]!;
      const undoId = `undo-${++seq}`;
      try {
        changes.undo(undoId, target.id, PERSON);
        undoable.splice(idx, 1);
        if (target.action === "workspace.remove") {
          oracle.undoRemove(target.workspace!, target.at, target.clients!, target.id, now);
          pools.pass();
          measureNow();
        } else oracle.undoChange(target.id, now);
        counts["undoOk"]!++;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        counts["undoRefused"]!++;
      }
    } else if (op === "coverEdit" && joined.length > 0) {
      const budget = oneOf(BUDGETS);
      const available = ALL_SOURCES.filter((source) => source.kind !== "thread-group" && joined.includes(source.workspace as WorkspaceId));
      // Sometimes save an empty or identical cover list to exercise Rule C.
      const chosen = random() < 0.25 ? [] : available.filter(() => random() < 0.35);
      const id = `edit-${++seq}`;
      changes.make(id, "budget.edit", PERSON, () => ({ settings: budgets.settingsFor(withEditedBudget(budgets.now(), budget, budget, chosen, there())) }));
      oracle.recordCovers(now, budgets.now().covers, id, true);
      undoable.push({ id, action: "budget.edit", at: now });
      counts["coverEdit"]!++;
    } else if (op === "label" && joined.length > 0) {
      const ws = oneOf(joined);
      const thread = oneOf(THREADS.filter((t) => t.workspace === ws));
      const owner = random() < 0.25 ? null : oneOf([...BUDGETS, UNASSIGNED]);
      labels.say(ws, thread.id, { owner }, PERSON);
      oracle.say(now, ws, thread.id, owner);
      counts["label"]!++;
    } else if (op === "loanClaim" && joined.length > 0) {
      const ws = oneOf(joined);
      const thread = oneOf(THREADS.filter((t) => t.workspace === ws));
      const budget = budgetFor(budgets.now().division, labels.labelOf(ws, thread.id).owner.value);
      const run = random() < 0.5 ? null : `loan-run-${++seq}`;
      claims.make({ workspace: ws, thread: thread.id, run, after: null }, { budget, loans: { [POOL]: 0.6 } });
      if (run !== null) runningRuns.add(`${ws}:${run}`);
      heldWorkspaces.set(ws, thread.id);
      counts["loanClaim"]!++;
    }
  };

  for (let step = 0; now < END - DAY; step++) {
    const jump = Math.floor(3 * HOUR + random() * 6 * HOUR);
    // Land mid-interval sometimes and on exact interval boundaries sometimes.
    now += jump + (random() < 0.5 ? Math.floor(random() * INTERVAL) : 0);
    now = Math.min(now, END - INTERVAL);
    await pools.read();
    pools.pass();
    measureNow();
    check(`after pass ${step}`, true);
    for (let k = 0; k < 5; k++) {
      act();
      check(`after act ${step}.${k}`, false);
      // Advance a few seconds or minutes so undos happen both within and across interval boundaries.
      now = Math.min(now + Math.floor(random() * 4 * MINUTE), END - INTERVAL);
    }
  }
  now = END;
  await pools.read();
  pools.pass();
  measureNow();
  check("final", true);
  assert.ok(store.periodsOf(LIMIT).length >= 2, `expected at least 2 settled weeks, got ${store.periodsOf(LIMIT).length}`);
  return counts;
}

const SEEDS = (process.env["SEEDS"] ?? "11,23,37,41").split(",").map(Number);
const totals: Record<string, number> = {};

suite("random multi-week workspace sequences against plain oracle", { concurrency: 6 }, () => {
  for (const seed of SEEDS) {
    test(`removals, rejoins, undos, covers, unregistered keys, and loan claims match oracle (seed ${seed})`, async () => {
      const counts = await play(seed);
      for (const [k, v] of Object.entries(counts)) totals[k] = (totals[k] ?? 0) + v;
    });
  }
});

test("all random workspace scenarios exercised every kind of event", () => {
  for (const key of ["remove", "rejoin", "pendingJoin", "activatePending", "undoOk", "undoRefused", "coverEdit", "label", "loanClaim", "loanRemoved"]) {
    assert.ok((totals[key] ?? 0) >= 1, `${key} never happened (${JSON.stringify(totals)})`);
  }
});
