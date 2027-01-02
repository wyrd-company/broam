import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { divisionView } from "../src/api/division.ts";
import { isSound, Refused, withEditedBudget, withNewBudget, withoutWorkspace, type There } from "../src/budgets/budgets.ts";
import { budgetFor, UNASSIGNED } from "../src/budgets/division.ts";
import type { Going, GoingClaim } from "../src/decisions/standing.ts";
import type { Source } from "../src/interface/v0-2/http-api.generated.ts";
import { sourceKey, sourceOf } from "../src/labels/labels.ts";
import { measure } from "../src/pools/measure.ts";
import { DAY, HOUR, INTERVAL, intervalAt, intervalFrom, MINUTE, poolId, WEEK, type Seconds, type Usage } from "../src/pools/types.ts";
import { UNASSIGNED_BUDGET } from "../src/store/budget-tables.ts";
import { Store, WORKSPACE_HELD, WORKSPACE_REMOVED, type Person } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
import { Claims } from "../src/turns/claims.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired } from "./wired.ts";

// Random multi-week sequences of removing workspaces, joining again (including pending joins), undoing,
// changing covers (including thread-group covers), use by registered and unregistered keys (including later
// registering an unregistered key on another workspace), and runs on a loan, over multiple weeks with resets.
// Every cover map, undo decision, open charge, and settled charge is computed independently by PlainOracle
// from the actions and design rules, and asserted against Broam.

const END = MONDAY + 13 * DAY;
const UNDOABLE = 10 * MINUTE;
const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;
const POOL = poolId(LIMIT);
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const WORKSPACES = ["w1", "w2", "w3"] as const;
const REGISTERED_KEYS = ["agents/k1", "agents/k2", "agents/k3", "agents/k4"] as const;
const UNREGISTERED_KEY = "agents/unreg";
const ALL_KEYS = [...REGISTERED_KEYS, UNREGISTERED_KEY] as const;
const PROJECTS = ["shop", "docs"] as const;
const BUDGETS = ["storefront", "billing", "ops"] as const;
const GROUP = { id: "g1", name: "Checkout" } as const;

type WorkspaceId = (typeof WORKSPACES)[number];
type Random = () => number;

interface ThreadSpec {
  readonly workspace: WorkspaceId;
  readonly id: string;
  readonly project: (typeof PROJECTS)[number];
  readonly group: typeof GROUP | null;
  readonly session: string;
}

const THREADS: readonly ThreadSpec[] = WORKSPACES.flatMap((workspace) =>
  PROJECTS.map((project) => ({
    workspace,
    id: `${workspace}-${project}`,
    project,
    group: project === "shop" && (workspace === "w1" || workspace === "w2") ? GROUP : null,
    session: `s-${workspace}-${project}`,
  })),
);
const BY_SESSION = new Map(THREADS.map((thread) => [thread.session, thread]));

const ALL_SOURCES: readonly Source[] = [
  ...WORKSPACES.map((workspace): Source => ({ kind: "workspace", workspace })),
  ...WORKSPACES.flatMap((workspace) => PROJECTS.map((project): Source => ({ kind: "project", workspace, project }))),
  { kind: "thread-group", "thread-group": GROUP.id },
];

interface SettingEntry {
  readonly value: unknown;
  readonly change: string;
}

interface ChangeRecord {
  readonly id: string;
  readonly action: "budget.add" | "budget.edit" | "workspace.remove" | "workspace.hold";
  readonly at: Seconds;
  readonly nextReset: Seconds | null;
  readonly replaced: readonly { readonly name: string; readonly before: SettingEntry | null }[];
  /** Indices into `events` for `covered` events written by this change. */
  readonly coveredIndices: readonly number[];
  readonly removed?: { readonly workspace: WorkspaceId; readonly activeClients: readonly string[]; readonly allClients: readonly string[]; readonly tokens: readonly string[] };
  undoneBy: string | null;
  forgotten: boolean;
}

interface OracleRemoval {
  readonly number: number;
  readonly change: string;
  readonly workspace: WorkspaceId;
  readonly at: Seconds;
  undoneAt: Seconds | null;
  undoneNumber: number | null;
  rejoinedAt: Seconds | null;
  rejoinedNumber: number | null;
  /** Charges settled once for this removal, keyed by `interval\nclient\nsession`. */
  readonly settled: Map<string, { readonly workspace: WorkspaceId; readonly thread: string | null; readonly owner: string | null }>;
}

const cKey = (interval: Seconds, client: string, session: string): string => `${interval}\n${client}\n${session}`;

/** Plain independent record of workspaces, keys, covers, settings, undo rules, removals, and charge attribution. */
class PlainOracle {
  #seq = 0;
  revision = 0;
  readonly joined = new Set<WorkspaceId>();
  readonly activeClients = new Map<WorkspaceId, string[]>();
  readonly pendingJoins = new Map<WorkspaceId, { readonly token: string; readonly clients: readonly string[] }[]>();
  readonly activeTokens = new Map<WorkspaceId, string[]>();
  readonly removedAt = new Map<WorkspaceId, Seconds>();
  readonly keySpans: { readonly client: string; readonly workspace: WorkspaceId; readonly since: Seconds; readonly sinceNumber: number; until: Seconds | null; untilNumber: number | null }[] = [];
  readonly covers = new Map<string, string>();
  readonly settings = new Map<string, SettingEntry>();
  readonly changes = new Map<string, ChangeRecord>();
  readonly removals: OracleRemoval[] = [];
  readonly events: (
    | { readonly number: number; readonly at: Seconds; readonly kind: "covered"; readonly source: string; readonly budget: string | null; readonly isWhole: boolean; readonly change: string | null; undoneAt: Seconds | null; undoneNumber: number | null }
    | { readonly number: number; readonly at: Seconds; readonly kind: "said"; readonly workspace: WorkspaceId; readonly thread: string; readonly owner: string | null; undoneAt: Seconds | null; undoneNumber: number | null }
  )[] = [];
  readonly #usageByInterval: ReadonlyMap<Seconds, readonly Usage[]>;

  constructor(usageByInterval: ReadonlyMap<Seconds, readonly Usage[]>) {
    this.#usageByInterval = usageByInterval;
  }

  #next(): number {
    return ++this.#seq;
  }

  /** Computes the current settings map from the oracle's own cover map and budget list. */
  #coverSettings(covers: ReadonlyMap<string, string>): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (const budget of BUDGETS) {
      if (!this.settings.has(`budget:${budget}`)) continue;
      out.set(`budget:${budget}`, budget);
      out.set(`covers:${budget}`, [...covers].filter(([, by]) => by === budget).map(([key]) => key).sort());
    }
    for (const [key, budget] of covers) out.set(`cover:${key}`, budget);
    return out;
  }

  #applySettings(changeId: string, next: ReadonlyMap<string, unknown>): { readonly name: string; readonly before: SettingEntry | null }[] {
    const replaced: { readonly name: string; readonly before: SettingEntry | null }[] = [];
    for (const [name, value] of next) {
      const before = this.settings.get(name) ?? null;
      this.settings.set(name, { value, change: changeId });
      replaced.push({ name, before });
    }
    return replaced;
  }

  #recordCoverEvents(at: Seconds, nextCovers: ReadonlyMap<string, string>, change: string, isWhole: boolean): number[] {
    const current = new Map<string, string | null>();
    for (const event of this.events) if (event.kind === "covered" && event.undoneAt === null) current.set(event.source, event.budget);
    const indices: number[] = [];
    for (const source of ALL_SOURCES.map(sourceKey)) {
      const next = nextCovers.get(source) ?? null;
      if ((current.get(source) ?? null) !== next) {
        indices.push(this.events.length);
        this.events.push({ number: this.#next(), at, kind: "covered", source, budget: next, isWhole, change, undoneAt: null, undoneNumber: null });
      }
    }
    return indices;
  }

  #forgetOld(before: Seconds): void {
    for (const change of this.changes.values()) if (!change.forgotten && change.at < before) change.forgotten = true;
  }

  join(workspace: WorkspaceId, clients: readonly string[], token: string, at: Seconds, isFirst: boolean): void {
    if (isFirst) {
      if (this.removedAt.has(workspace)) {
        this.removedAt.delete(workspace);
        const rejoinNumber = this.#next();
        for (const rem of this.removals) {
          if (rem.workspace === workspace && rem.undoneAt === null && rem.rejoinedAt === null) {
            rem.rejoinedAt = at;
            rem.rejoinedNumber = rejoinNumber;
          }
        }
        this.settings.delete(WORKSPACE_REMOVED(workspace));
        this.settings.delete(WORKSPACE_HELD(workspace));
      }
      this.joined.add(workspace);
      this.pendingJoins.set(workspace, []);
      this.activeTokens.set(workspace, [token]);
      this.giveKeys(workspace, clients, at);
      this.revision += 1;
    } else {
      this.pendingJoins.getOrInsertComputed(workspace, () => []).push({ token, clients });
      this.activeTokens.getOrInsertComputed(workspace, () => []).push(token);
    }
  }

  activatePending(workspace: WorkspaceId, token: string, at: Seconds): boolean {
    const tokens = this.activeTokens.get(workspace) ?? [];
    const idx = tokens.indexOf(token);
    if (idx <= 0) return false;
    tokens.splice(0, idx);
    const pending = this.pendingJoins.get(workspace) ?? [];
    const pIdx = pending.findIndex((p) => p.token === token);
    const chosen = pending[pIdx]!;
    pending.splice(0, pIdx + 1);
    this.giveKeys(workspace, chosen.clients, at);
    this.revision += 1;
    return true;
  }

  giveKeys(workspace: WorkspaceId, clients: readonly string[], at: Seconds): void {
    const order = this.#next();
    this.activeClients.set(workspace, [...clients]);
    for (const span of this.keySpans) {
      if (span.workspace === workspace && span.until === null && !clients.includes(span.client)) {
        span.until = at;
        span.untilNumber = order;
      }
    }
    for (const client of clients) {
      if (this.keySpans.some((span) => span.client === client && span.workspace === workspace && span.until === null)) continue;
      this.keySpans.push({ client, workspace, since: at, sinceNumber: order, until: null, untilNumber: null });
    }
  }

  addBudget(id: string, budget: string, chosen: readonly Source[], at: Seconds, nextReset: Seconds | null): void {
    this.#forgetOld(at - UNDOABLE);
    const beforeSettings = this.#coverSettings(this.covers);
    const nextCovers = new Map(this.covers);
    for (const key of chosen.map(sourceKey)) nextCovers.set(key, budget);
    this.covers.clear();
    for (const [k, v] of nextCovers) this.covers.set(k, v);
    const write = new Map<string, unknown>([
      [`budget:${budget}`, budget],
      [`covers:${budget}`, [...nextCovers].filter(([, by]) => by === budget).map(([key]) => key).sort()],
      [`share:budget:${budget}`, 20],
    ]);
    for (const key of chosen.map(sourceKey)) write.set(`cover:${key}`, budget);
    const afterSettings = this.#coverSettings(nextCovers);
    for (const name of new Set([...beforeSettings.keys(), ...afterSettings.keys()])) {
      if (!write.has(name) && JSON.stringify(beforeSettings.get(name)) !== JSON.stringify(afterSettings.get(name))) write.set(name, afterSettings.get(name) ?? null);
    }
    const replaced = this.#applySettings(id, write);
    const coveredIndices = this.#recordCoverEvents(at, nextCovers, id, true);
    this.changes.set(id, { id, action: "budget.add", at, nextReset, replaced, coveredIndices, undoneBy: null, forgotten: false });
    this.revision += 1;
  }

  editBudget(id: string, budget: string, chosen: readonly Source[], at: Seconds, nextReset: Seconds | null): void {
    this.#forgetOld(at - UNDOABLE);
    const beforeSettings = this.#coverSettings(this.covers);
    const nextCovers = new Map([...this.covers].filter(([, by]) => by !== budget));
    for (const key of chosen.map(sourceKey)) nextCovers.set(key, budget);
    const afterSettings = this.#coverSettings(nextCovers);
    const named = new Set([`budget:${budget}`, `covers:${budget}`, ...chosen.map((s) => `cover:${sourceKey(s)}`)]);
    const write = new Map<string, unknown>();
    for (const name of new Set([...beforeSettings.keys(), ...afterSettings.keys(), ...named])) {
      if (named.has(name) || JSON.stringify(beforeSettings.get(name)) !== JSON.stringify(afterSettings.get(name))) write.set(name, afterSettings.get(name) ?? null);
    }
    this.covers.clear();
    for (const [k, v] of nextCovers) this.covers.set(k, v);
    const replaced = this.#applySettings(id, write);
    const coveredIndices = this.#recordCoverEvents(at, nextCovers, id, true);
    this.changes.set(id, { id, action: "budget.edit", at, nextReset, replaced, coveredIndices, undoneBy: null, forgotten: false });
    this.revision += 1;
  }

  holdWorkspace(id: string, workspace: WorkspaceId, held: boolean, at: Seconds, nextReset: Seconds | null): void {
    this.#forgetOld(at - UNDOABLE);
    const replaced = this.#applySettings(id, new Map([[WORKSPACE_HELD(workspace), held]]));
    this.changes.set(id, { id, action: "workspace.hold", at, nextReset, replaced, coveredIndices: [], undoneBy: null, forgotten: false });
    this.revision += 1;
  }

  removeWorkspace(id: string, workspace: WorkspaceId, at: Seconds, nextReset: Seconds | null): void {
    this.#forgetOld(at - UNDOABLE);
    // Snapshot charges of this workspace up to the end of the removal interval using what stood strictly before this removal's sequence number!
    const removalNumber = this.#next();
    const settled = this.#settleWorkspaceAt(workspace, at, removalNumber);
    const active = [...(this.activeClients.get(workspace) ?? [])];
    const pending = this.pendingJoins.get(workspace) ?? [];
    const allClients = [...new Set([...active, ...pending.flatMap((p) => p.clients)])];
    const tokens = [...(this.activeTokens.get(workspace) ?? [])];

    const beforeSettings = this.#coverSettings(this.covers);
    const nextCovers = new Map([...this.covers].filter(([key]) => {
      const source = sourceOf(key);
      return !("workspace" in source) || source.workspace !== workspace;
    }));
    const afterSettings = this.#coverSettings(nextCovers);
    const write = new Map<string, unknown>();
    for (const name of new Set([...beforeSettings.keys(), ...afterSettings.keys()])) {
      if (JSON.stringify(beforeSettings.get(name)) !== JSON.stringify(afterSettings.get(name))) write.set(name, afterSettings.get(name) ?? null);
    }
    write.set(WORKSPACE_REMOVED(workspace), { at, clients: active });
    write.set(WORKSPACE_HELD(workspace), null);

    this.covers.clear();
    for (const [k, v] of nextCovers) this.covers.set(k, v);
    const replaced = this.#applySettings(id, write);
    this.joined.delete(workspace);
    this.removedAt.set(workspace, at);
    for (const span of this.keySpans) {
      if (span.workspace === workspace && span.until === null) {
        span.until = at;
        span.untilNumber = removalNumber;
      }
    }
    this.removals.push({ number: removalNumber, change: id, workspace, at, undoneAt: null, undoneNumber: null, rejoinedAt: null, rejoinedNumber: null, settled });
    const coveredIndices = this.#recordCoverEvents(at, nextCovers, id, false);
    this.changes.set(id, { id, action: "workspace.remove", at, nextReset, replaced, coveredIndices, removed: { workspace, activeClients: active, allClients, tokens }, undoneBy: null, forgotten: false });
    this.revision += 1;
  }

  say(at: Seconds, workspace: WorkspaceId, thread: string, owner: string | null): void {
    this.events.push({ number: this.#next(), at, kind: "said", workspace, thread, owner, undoneAt: null, undoneNumber: null });
  }

  /** Independently decides whether undoing `targetId` at `at` must succeed or be refused, and applies it if allowed. */
  tryUndo(undoId: string, targetId: string, at: Seconds, lastWeekEnd: Seconds): boolean {
    this.#forgetOld(at - UNDOABLE);
    const target = this.changes.get(targetId);
    if (target === undefined || target.undoneBy !== null || target.forgotten) return false;
    const until = Math.min(target.at + UNDOABLE, target.nextReset ?? Infinity);
    if ((until < target.at + UNDOABLE && until <= at) || lastWeekEnd > target.at) return false;

    // Was any thread covered or uncovered by this change labelled since?
    if (this.#isChangedSince(target)) return false;

    // Rule C: every setting written by `target` must still be owned by `target` (no newer write to the same setting).
    if (target.replaced.some(({ name }) => this.settings.get(name)?.change !== target.id)) return false;

    // For workspace.remove: check workspace still removed at `target.at`, keys not taken (active + pending), tokens not taken.
    if (target.removed !== undefined) {
      const { workspace, activeClients, allClients, tokens } = target.removed;
      if (this.removedAt.get(workspace) !== target.at) return false;
      for (const other of this.joined) {
        if (other === workspace) continue;
        const otherKeys = new Set([...(this.activeClients.get(other) ?? []), ...(this.pendingJoins.get(other) ?? []).flatMap((p) => p.clients)]);
        if (allClients.some((k) => otherKeys.has(k))) return false;
        const otherTokens = new Set(this.activeTokens.get(other) ?? []);
        if (tokens.some((t) => otherTokens.has(t))) return false;
      }
      const rem = this.removals.find((r) => r.change === target.id);
      if (rem === undefined || rem.undoneAt !== null || rem.rejoinedAt !== null) return false;
      if (activeClients.some((k) => this.keySpans.some((s) => s.client === k && s.workspace !== workspace && (s.until === null || s.untilNumber! > rem.number)))) return false;
    }

    // Check joined-workspace soundness of the restored cover map BEFORE mutating anything!
    const nextJoined = new Set(this.joined);
    if (target.removed !== undefined) nextJoined.add(target.removed.workspace);
    const nextCovers = new Map(this.covers);
    for (const { name, before } of target.replaced) {
      if (!name.startsWith("cover:")) continue;
      const key = name.slice("cover:".length);
      if (before === null || before.value === null) nextCovers.delete(key);
      else nextCovers.set(key, before.value as string);
    }
    for (const key of nextCovers.keys()) {
      const source = sourceOf(key);
      if ("workspace" in source && !nextJoined.has(source.workspace as WorkspaceId)) return false;
    }

    // Apply undo!
    const undoNumber = this.#next();
    for (const { name, before } of target.replaced) {
      if (before === null) this.settings.delete(name);
      else this.settings.set(name, before);
    }
    this.covers.clear();
    for (const [k, v] of nextCovers) this.covers.set(k, v);
    if (target.removed !== undefined) {
      const { workspace, activeClients } = target.removed;
      const rem = this.removals.find((r) => r.change === target.id)!;
      this.joined.add(workspace);
      this.removedAt.delete(workspace);
      this.activeClients.set(workspace, [...activeClients]);
      for (const client of activeClients) {
        const lastKey = this.keySpans.findLast((span) => span.workspace === workspace && span.client === client && span.untilNumber === rem.number);
        if (lastKey !== undefined) {
          lastKey.until = null;
          lastKey.untilNumber = null;
        }
      }
      rem.undoneAt = at;
      rem.undoneNumber = undoNumber;
    }
    for (const event of this.events) {
      if ("change" in event && event.change === target.id && event.undoneAt === null) {
        event.undoneAt = at;
        event.undoneNumber = undoNumber;
      }
    }
    target.undoneBy = undoId;
    target.forgotten = true;
    this.revision += 1;
    return true;
  }

  #isChangedSince(target: ChangeRecord): boolean {
    if (target.coveredIndices.length === 0) return false;
    const active = this.events.filter((e) => e.undoneAt === null);
    for (const thread of THREADS) {
      const sources = new Set<string>([
        sourceKey({ kind: "workspace", workspace: thread.workspace }),
        sourceKey({ kind: "project", workspace: thread.workspace, project: thread.project }),
        ...(thread.group === null ? [] : [sourceKey({ kind: "thread-group", "thread-group": thread.group.id })]),
      ]);
      const since = active.findIndex((e) => e.kind === "covered" && e.change === target.id && sources.has(e.source));
      if (since !== -1 && active.slice(since + 1).some((e) => e.kind === "said" && e.workspace === thread.workspace && e.thread === thread.id)) return true;
    }
    return false;
  }

  /** Settles charges of `workspace` up to `intervalFrom(at)` using only events, keys, and removals strictly before `beforeNumber`. */
  #settleWorkspaceAt(workspace: WorkspaceId, at: Seconds, beforeNumber: number): Map<string, { readonly workspace: WorkspaceId; readonly thread: string | null; readonly owner: string | null }> {
    const closeAt = intervalFrom(at);
    const activeBefore = this.removals.filter((r) => r.number < beforeNumber && (r.undoneNumber === null || r.undoneNumber > beforeNumber));
    const already = new Map<string, { readonly workspace: WorkspaceId; readonly thread: string | null; readonly owner: string | null }>();
    for (const r of activeBefore) for (const [k, v] of r.settled) already.set(k, v);
    const evalOwner = this.#ownerEvaluator(this.events.filter((e) => e.number < beforeNumber && (e.undoneNumber === null || e.undoneNumber > beforeNumber)));
    const out = new Map<string, { readonly workspace: WorkspaceId; readonly thread: string | null; readonly owner: string | null }>();
    for (const [interval, items] of this.#usageByInterval) {
      if (interval >= closeAt) break;
      for (const item of items) {
        const key = cKey(interval, item.client!, item.session!);
        if (already.has(key)) continue;
        const known = BY_SESSION.get(item.session!)!;
        const byKey = this.keyOwnerBefore(item.client!, interval, beforeNumber);
        let ws: WorkspaceId | null = byKey;
        let thread: string | null = null;
        if (byKey !== null) {
          if (known.workspace === byKey) thread = known.id;
        } else if (!activeBefore.some((r) => r.workspace === known.workspace && interval >= r.at && (r.rejoinedNumber === null || r.rejoinedNumber >= beforeNumber || interval < intervalAt(r.rejoinedAt!)))) {
          ws = known.workspace;
          thread = known.id;
        }
        if (ws !== workspace) continue;
        out.set(key, { workspace: ws, thread, owner: evalOwner(ws, thread, known.project, known.group, interval) });
      }
    }
    return out;
  }

  #isInRemovalGap(workspace: WorkspaceId, interval: Seconds, active: readonly OracleRemoval[], asOf: Seconds): boolean {
    return active.some((r) => r.workspace === workspace && interval >= r.at && (r.rejoinedAt === null || r.rejoinedAt >= asOf || interval < intervalAt(r.rejoinedAt)));
  }

  /** Who owned `client` at `interval` strictly before action `beforeNumber`. */
  keyOwnerBefore(client: string, interval: Seconds, beforeNumber: number): WorkspaceId | null {
    const candidates = this.keySpans.filter((span) => span.client === client && span.sinceNumber < beforeNumber && (span.untilNumber === null || span.untilNumber >= beforeNumber || span.until! > interval));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.since <= interval) - Number(a.since <= interval) || a.since - b.since || a.sinceNumber - b.sinceNumber);
    const chosen = candidates[0]!.workspace;
    if (this.removals.some((r) => r.workspace === chosen && r.number < beforeNumber && r.undoneNumber !== null && r.undoneNumber > beforeNumber && interval >= r.at)) return null;
    return chosen;
  }

  /** Who owned `client` at `interval` as of interval end `asOf`, following Broam's key-ownership rule. */
  keyOwnerAt(client: string, interval: Seconds, asOf: Seconds): WorkspaceId | null {
    const candidates = this.keySpans.filter((span) => span.client === client && span.since < asOf && (span.until === null || span.until > interval));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.since <= interval) - Number(a.since <= interval) || a.since - b.since || a.sinceNumber - b.sinceNumber);
    const chosen = candidates[0]!.workspace;
    if (this.removals.some((r) => r.workspace === chosen && r.at < asOf && r.undoneAt !== null && r.undoneAt >= asOf && interval >= r.at)) return null;
    return chosen;
  }

  #ownerEvaluator(active: PlainOracle["events"]): (workspace: WorkspaceId, thread: string | null, project: (typeof PROJECTS)[number], group: typeof GROUP | null, interval: Seconds) => string | null {
    const times: Seconds[] = [];
    const saidByThread = new Map<string, { readonly idx: number; readonly owner: string | null }[]>();
    const coveredBySource = new Map<string, { readonly idx: number; readonly budget: string | null; readonly isWhole: boolean }[]>();
    for (let idx = 0; idx < active.length; idx++) {
      const event = active[idx]!;
      times.push(Math.max(event.at, times.at(-1) ?? 0));
      if (event.kind === "said") saidByThread.getOrInsertComputed(`${event.workspace}\n${event.thread}`, () => []).push({ idx, owner: event.owner });
      else coveredBySource.getOrInsertComputed(event.source, () => []).push({ idx, budget: event.budget, isWhole: event.isWhole });
    }
    const sourcesOf = (workspace: WorkspaceId, thread: string | null, project: (typeof PROJECTS)[number], group: typeof GROUP | null): string[] =>
      thread === null
        ? [sourceKey({ kind: "workspace", workspace })]
        : [...(group === null ? [] : [sourceKey({ kind: "thread-group", "thread-group": group.id })]), sourceKey({ kind: "project", workspace, project }), sourceKey({ kind: "workspace", workspace })];
    const freeCache = new Map<string, boolean>();
    const isFree = (workspace: WorkspaceId, thread: string, project: (typeof PROJECTS)[number], group: typeof GROUP | null, firstIdx: number): boolean => {
      const k = `${workspace}\n${thread}\n${firstIdx}`;
      let cached = freeCache.get(k);
      if (cached === undefined) {
        const sources = sourcesOf(workspace, thread, project, group);
        const ownSaid = (saidByThread.get(`${workspace}\n${thread}`) ?? []).filter(({ idx }) => idx < firstIdx);
        const ownCov = sources.map((s) => (coveredBySource.get(s) ?? []).filter(({ idx }) => idx < firstIdx));
        const cutPoints = [...new Set([...ownSaid.map(({ idx }) => idx), ...ownCov.flat().map(({ idx }) => idx)])];
        cached = cutPoints.every((pt) => {
          const count = pt + 1;
          const lastSaid = ownSaid.findLast(({ idx }) => idx < count);
          if (lastSaid?.owner != null) return false;
          for (const cov of ownCov) {
            const lastCov = cov.findLast(({ idx }) => idx < count);
            if (lastCov?.budget != null) return false;
          }
          return true;
        });
        freeCache.set(k, cached);
      }
      return cached;
    };
    const purposeCache = new Map<string, string | null>();
    return (workspace, thread, project, group, interval) => {
      let lo = 0;
      let hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (intervalAt(times[mid]!) <= interval) lo = mid + 1;
        else hi = mid;
      }
      const knownCount = lo;
      const k = `${workspace}\n${thread}\n${knownCount}`;
      if (purposeCache.has(k)) return purposeCache.get(k)!;
      let owner: string | null = null;
      if (thread !== null) {
        const saidEvents = saidByThread.get(`${workspace}\n${thread}`) ?? [];
        const first = saidEvents.find((e) => e.owner !== null);
        if (first !== undefined) {
          if (first.idx < knownCount) owner = saidEvents.findLast(({ idx }) => idx < knownCount)!.owner;
          else if (isFree(workspace, thread, project, group, first.idx)) owner = first.owner;
        }
      }
      if (owner === null) {
        for (const source of sourcesOf(workspace, thread, project, group)) {
          const covered = (coveredBySource.get(source) ?? []).findLast(({ idx, isWhole }) => isWhole || idx < knownCount);
          if (covered?.budget != null) {
            owner = covered.budget;
            break;
          }
        }
      }
      purposeCache.set(k, owner);
      return owner;
    };
  }

  /** Evaluates every charge as of `end` (with settled removed-workspace charges checked FIRST, before all others). */
  evaluator(end: Seconds): (client: string, session: string, interval: Seconds) => { readonly workspace: WorkspaceId | null; readonly thread: string | null; readonly owner: string | null } {
    const activeRemovals = this.removals.filter((r) => r.at < end && (r.undoneAt === null || r.undoneAt >= end));
    const settled = new Map<string, { readonly workspace: WorkspaceId; readonly thread: string | null; readonly owner: string | null }>();
    for (const r of activeRemovals) for (const [k, v] of r.settled) settled.set(k, v);
    const activeEvents = this.events.filter((event) => event.at < end && (event.undoneAt === null || event.undoneAt >= end));
    const ownerAt = this.#ownerEvaluator(activeEvents);
    const byKeyCache = new Map<string, WorkspaceId | null>();
    const gapCache = new Map<string, boolean>();
    return (client, session, interval) => {
      const fixed = settled.get(cKey(interval, client, session));
      if (fixed !== undefined) return fixed;
      const known = BY_SESSION.get(session)!;
      const byKey = byKeyCache.getOrInsertComputed(`${client}\n${interval}`, () => this.keyOwnerAt(client, interval, end));
      let workspace: WorkspaceId | null = byKey;
      let thread: string | null = null;
      if (byKey !== null) {
        if (known.workspace === byKey) thread = known.id;
      } else if (!gapCache.getOrInsertComputed(`${known.workspace}\n${interval}`, () => this.#isInRemovalGap(known.workspace, interval, activeRemovals, end))) {
        workspace = known.workspace;
        thread = known.id;
      }
      if (workspace === null) return { workspace: null, thread: null, owner: null };
      return { workspace, thread, owner: ownerAt(workspace, thread, known.project, known.group, interval) };
    };
  }
}

interface PendingJoin {
  readonly workspace: WorkspaceId;
  readonly token: string;
  readonly clients: readonly string[];
}

interface Undoable {
  readonly id: string;
  readonly action: "workspace.remove" | "workspace.hold" | "budget.edit";
  readonly at: Seconds;
  readonly workspace?: WorkspaceId;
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
  const oracle = new PlainOracle(usageByInterval);
  const pending = new Map<WorkspaceId, PendingJoin[]>();
  const activeTokens = new Map<WorkspaceId, string[]>();
  const undoable: Undoable[] = [];
  const savedPresses: { readonly id: string; readonly action: string; readonly revision: number; readonly answer: Record<string, unknown> }[] = [];
  let revState = seed * 65537 + 313;
  const revRandom: Random = () => (revState = (revState * 48271) % 2147483647) / 2147483647;
  let seq = 0;
  let lastReadAt = 0;
  const counts: Record<string, number> = { remove: 0, hold: 0, rejoin: 0, pendingJoin: 0, activatePending: 0, undoOk: 0, undoRefused: 0, coverEdit: 0, groupCover: 0, takeUnregKey: 0, label: 0, loanClaim: 0, loanRemoved: 0, sameSecond: 0, stale: 0, repeat: 0 };

  for (const [index, workspace] of WORKSPACES.entries()) {
    const client = REGISTERED_KEYS[index]!;
    const token = `tok-init-${workspace}`;
    store.join({ workspace, name: workspace, address: `http://${workspace}`, clients: [client], token, session: `sess-${token}` }, now);
    oracle.join(workspace, [client], token, now, true);
    activeTokens.set(workspace, [token]);
    const ownThreads = THREADS.filter((t) => t.workspace === workspace);
    store.saveThreads(ownThreads.map((t) => ({ workspace, id: t.id, project: t.project, title: t.id, parent: null, group: t.group, latestRun: "init", latestRunAt: now })));
    for (const t of ownThreads) store.saveSessions(workspace, t.id, "init", [t.session], now);
  }
  labels.follow();

  const there = (): There => ({
    pools: new Map([[POOL, "Claude"]]),
    sources: new Set([
      ...store.workspaces().map(({ id }) => sourceKey({ kind: "workspace", workspace: id })),
      ...store.projects().map(({ workspace, id }) => sourceKey({ kind: "project", workspace, project: id })),
      ...store.workspaces().flatMap(({ id }) => PROJECTS.map((project) => sourceKey({ kind: "project", workspace: id, project }))),
      ...store.threadGroups().map(({ id }) => sourceKey({ kind: "thread-group", "thread-group": id })),
    ]),
  });

  /** The next weekly reset as known by Broam's latest standing (from the test's own reset schedule). */
  const oracleNextReset = (): Seconds | null => {
    const current = pools.latest.pools[0]?.state?.present;
    if (current === undefined || current === null || current.resetsAt <= now) return null;
    return current.resetsAt;
  };
  /** The latest weekly reset already seen in readings delivered to Broam. */
  const oracleLastWeekEnd = (): Seconds => {
    const ended = resets.filter((reset) => reset > MONDAY && reset <= lastReadAt);
    return ended.length === 0 ? 0 : Math.max(...ended);
  };

  const initialCovers: Record<(typeof BUDGETS)[number], Source[]> = {
    storefront: [{ kind: "workspace", workspace: "w1" }],
    billing: [{ kind: "workspace", workspace: "w2" }],
    ops: [{ kind: "project", workspace: "w3", project: "shop" }],
  };
  for (const budget of BUDGETS) {
    const id = `init-${budget}`;
    const rev = oracle.revision;
    const answer = changes.make(id, "budget.add", PERSON, () => ({ settings: budgets.settingsFor(withNewBudget(budgets.now(), { name: budget, owner: budget, product: null, share: 20, covers: initialCovers[budget] }, there())), setsLimit: true }), rev);
    savedPresses.push({ id, action: "budget.add", revision: rev, answer });
    oracle.addBudget(id, budget, initialCovers[budget], now, oracleNextReset());
    assert.deepEqual(budgets.now().covers, oracle.covers, `initial covers after ${id}`);
    assert.equal(store.divisionRevision(), oracle.revision, `initial revision after ${id}`);
  }

  /** Measures the raw period at the exact timestamp `pools.latest` used, cached while `pools.latest` and filled keys are unchanged. */
  let cachedRaw: { readonly key: string; readonly value: ReturnType<typeof measure> } | undefined;
  const rawAtLatest = (): ReturnType<typeof measure> => {
    const key = `${pools.latest.at}:${pools.latest.through}:${store.state("filled-in")}`;
    if (cachedRaw?.key !== key) cachedRaw = { key, value: measure(LIMIT, [LIMIT], [], { beginning: null, learned: null, readings: store.readingsOf(LIMIT), usage: store.usageOf(LIMIT, 0), through: pools.latest.through }, pools.latest.at) };
    return cachedRaw.value;
  };

  /** Checks all invariants: independent cover map, oracle charge match (open + settled), key uniqueness, and no leftovers of removed workspaces. */
  const check = (context: string, checkSettled = false): void => {
    standings.refresh();
    const { division, covers } = budgets.now();
    assert.ok(isSound({ division, covers }, (workspace) => store.isJoined(workspace)), `sound: ${context}`);
    assert.deepEqual(covers, oracle.covers, `covers mismatch: ${context}`);
    assert.equal(store.divisionRevision(), oracle.revision, `revision mismatch: ${context}`);
    const joined = store.workspaces();
    const joinedIds = new Set(joined.map(({ id }) => id));
    assert.deepEqual(joinedIds, oracle.joined, `joined workspaces mismatch: ${context}`);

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
        const source = sourceOf(key);
        assert.ok(!("workspace" in source) || source.workspace !== ws, `cover ${key} still references removed ${ws} (${context})`);
      }
      assert.equal(turnStore.claims().some((c) => c.workspace === ws), false, `turnStore claim left for removed ${ws} (${context})`);
      assert.equal(standings.now.claims.some((c) => c.workspace === ws), false, `standing claim left for removed ${ws} (${context})`);
      assert.equal(standings.now.combined.borrower?.usedBy?.[ws], undefined, `borrower usedBy left for removed ${ws} (${context})`);
    }

    // 3. Open period and settled periods match the plain independent oracle charge-for-charge!
    const poolNow = standings.now.pools.get(POOL)!;
    const view = divisionView({ now, corrections: [], standing: standings.now, covers, revision: store.divisionRevision() });
    const shown = view.pools[0]!;
    const tenths = (percents: readonly number[]): number => percents.reduce((sum, one) => sum + Math.round(one * 10), 0);
    assert.equal(tenths([...view.budgets.map((b) => b.pools[0]!.own.used), shown.outside ?? 0, shown["before-measuring"], shown["not-divided"]]), tenths([shown.used ?? 0]), `tenths sum: ${context}`);

    const raw = rawAtLatest();
    if (raw.state.present !== null) {
      // Once `now` passes the pool's reset before the next pass, `asTimePasses` zeroes the expired week's slices.
      if (now >= raw.state.present.resetsAt) {
        for (const [budget, slice] of poolNow.slices) assert.equal(slice.used, 0, `expected 0 after reset for ${budget} (${context})`);
      } else {
        const evalOpen = oracle.evaluator(Infinity);
        const expected = new Map<string, number>();
        for (const charge of raw.state.present.charges) {
          const { owner } = evalOpen(charge.client!, charge.session!, charge.interval);
          const budget = budgetFor(division, { owner });
          expected.set(budget, (expected.get(budget) ?? 0) + charge.percent);
        }
        for (const [budget, slice] of poolNow.slices) {
          if (Math.abs(slice.used - (expected.get(budget) ?? 0)) > 0.0005) {
            const diffs = raw.state.present.charges.flatMap((c) => {
              const b = budgetFor(division, standings.now.workOf(c).purpose, c.interval);
              const o = budgetFor(division, { owner: evalOpen(c.client!, c.session!, c.interval).owner }, c.interval);
              return b === o ? [] : [{ c, b, o, broamWho: standings.now.workOf(c), oracleWho: evalOpen(c.client!, c.session!, c.interval) }];
            });
            assert.fail(`${context} counts=${JSON.stringify(counts)} budget=${budget}: actual=${slice.used} expected=${expected.get(budget) ?? 0} diffs=${JSON.stringify(diffs.slice(0, 3))}`);
          }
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
        const budget = budgetFor(division, { owner });
        expected.set(budget, (expected.get(budget) ?? 0) + charge.percent);
      }
      const actual = new Map<string, number>();
      for (const charge of settled.charges) {
        const budget = budgetFor(division, { owner: charge.owner });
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
    // Independent sub-stream probes for workspace.hold, stale revisions, and old-revision known-ID repeats without shifting the main scenario PRNG.
    if (oracle.revision > 0 && joined.length > 0 && revRandom() < 0.12) {
      const ws = joined[Math.floor(revRandom() * joined.length)]!;
      const staleId = `stale-${++seq}`;
      assert.throws(
        () => changes.make(staleId, "workspace.remove", PERSON, () => assert.fail("stale revision must not run work"), oracle.revision - 1),
        (error: unknown) => error instanceof Refused && error.refusal.code === "division-changed",
      );
      assert.equal(store.divisionRevision(), oracle.revision, "stale remove must not raise revision");
      counts["stale"]!++;
      void ws;
    }
    const olderSaved = savedPresses.filter(({ revision }) => revision < oracle.revision);
    if (olderSaved.length > 0 && revRandom() < 0.12) {
      const older = olderSaved[Math.floor(revRandom() * olderSaved.length)]!;
      const replayed = changes.make(older.id, older.action, PERSON, () => assert.fail("known change-id must not run work again"), older.revision);
      assert.deepEqual(replayed, older.answer);
      assert.equal(store.divisionRevision(), oracle.revision, "repeated press must not raise revision");
      counts["repeat"]!++;
    }
    if (joined.length > 0 && revRandom() < 0.12) {
      const ws = joined[Math.floor(revRandom() * joined.length)]!;
      const held = revRandom() < 0.5;
      const id = `hold-${++seq}`;
      const rev = oracle.revision;
      const nextReset = oracleNextReset();
      const answer = changes.make(id, "workspace.hold", PERSON, () => ({ settings: new Map([[WORKSPACE_HELD(ws), held]]) }), rev);
      savedPresses.push({ id, action: "workspace.hold", revision: rev, answer });
      oracle.holdWorkspace(id, ws, held, now, nextReset);
      undoable.push({ id, action: "workspace.hold", at: now, workspace: ws });
      counts["hold"]!++;
    }

    const op = oneOf(["remove", "rejoin", "pendingJoin", "activatePending", "undo", "undo", "coverEdit", "coverEdit", "label", "loanClaim"]);

    if (op === "remove" && joined.length > 0) {
      const ws = oneOf(joined);
      const found = store.workspaces().find(({ id }) => id === ws)!;
      const id = `rem-${++seq}`;
      const rev = oracle.revision;
      const hadClaim = turnStore.claims().some((c) => c.workspace === ws);
      const nextReset = oracleNextReset();
      const answer = changes.make(id, "workspace.remove", PERSON, () => {
        const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), ws));
        settings.set(WORKSPACE_REMOVED(ws), { at: now, clients: found.clients });
        settings.set(WORKSPACE_HELD(ws), null);
        return { settings };
      }, rev);
      savedPresses.push({ id, action: "workspace.remove", revision: rev, answer });
      claims.remove(ws);
      heldWorkspaces.delete(ws);
      for (const key of [...runningRuns]) if (key.startsWith(`${ws}:`)) runningRuns.delete(key);
      oracle.removeWorkspace(id, ws, now, nextReset);
      undoable.push({ id, action: "workspace.remove", at: now, workspace: ws });
      counts["remove"]!++;
      if (hadClaim) counts["loanRemoved"]!++;
    } else if (op === "rejoin" && removed.length > 0) {
      const ws = oneOf(removed);
      const key = oneOf(ALL_KEYS);
      if (store.ownerOf([key], ws) !== null) return;
      const token = `tok-${++seq}`;
      store.join({ workspace: ws, name: ws, address: `http://${ws}`, clients: [key], token, session: `sess-${token}` }, now);
      oracle.join(ws, [key], token, now, true);
      pending.delete(ws);
      activeTokens.set(ws, [token]);
      const ownThreads = THREADS.filter((t) => t.workspace === ws);
      store.saveThreads(ownThreads.map((t) => ({ workspace: ws, id: t.id, project: t.project, title: t.id, parent: null, group: t.group, latestRun: `r-${seq}`, latestRunAt: now })));
      for (const t of ownThreads) store.saveSessions(ws, t.id, `r-${seq}`, [t.session], now);
      labels.follow();
      pools.pass();
      counts["rejoin"]!++;
      if (key === UNREGISTERED_KEY) counts["takeUnregKey"]!++;
    } else if (op === "pendingJoin" && joined.length > 0) {
      const ws = oneOf(joined);
      const key = oneOf(ALL_KEYS);
      if (store.ownerOf([key], ws) !== null) return;
      const token = `tok-${++seq}`;
      store.join({ workspace: ws, name: ws, address: `http://${ws}`, clients: [key], token, session: `sess-${token}` }, now);
      oracle.join(ws, [key], token, now, false);
      pending.getOrInsertComputed(ws, () => []).push({ workspace: ws, token, clients: [key] });
      activeTokens.getOrInsertComputed(ws, () => []).push(token);
      counts["pendingJoin"]!++;
    } else if (op === "activatePending" && joined.length > 0) {
      const ws = oneOf(joined);
      const list = pending.get(ws);
      if (list === undefined || list.length === 0) return;
      const next = list.shift()!;
      const usedTok = store.workspaceOf(next.token, now);
      const oracleActivated = oracle.activatePending(ws, next.token, now);
      assert.equal(Boolean(usedTok?.isNew), oracleActivated, `activatePending mismatch for ${ws}`);
      if (usedTok?.isNew) {
        pools.pass();
        counts["activatePending"]!++;
        if (next.clients.includes(UNREGISTERED_KEY)) counts["takeUnregKey"]!++;
      }
    } else if (op === "undo" && undoable.length > 0) {
      const idx = random() < 0.7 ? undoable.length - 1 : Math.max(0, undoable.length - 2);
      const target = undoable[idx]!;
      const undoId = `undo-${++seq}`;
      const oracleOk = oracle.tryUndo(undoId, target.id, now, oracleLastWeekEnd());
      let broamOk = false;
      let refusedMsg = "";
      try {
        changes.undo(undoId, target.id, PERSON);
        broamOk = true;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        refusedMsg = error.message;
      }
      assert.equal(broamOk, oracleOk, `undo decision mismatch for ${target.action} ${target.id} at t=${now - MONDAY} (made at ${target.at - MONDAY}): broam=${broamOk} (${refusedMsg}) oracle=${oracleOk}`);
      if (broamOk) {
        undoable.splice(idx, 1);
        if (target.action === "workspace.remove") pools.pass();
        counts["undoOk"]!++;
      } else counts["undoRefused"]!++;
    } else if (op === "coverEdit" && joined.length > 0) {
      const budget = oneOf(BUDGETS);
      const available = ALL_SOURCES.filter((source) =>
        !("workspace" in source) ? joined.includes("w1") || joined.includes("w2") : joined.includes(source.workspace as WorkspaceId),
      );
      // Sometimes save an empty or identical cover list to exercise Rule C.
      const chosen = random() < 0.25 ? [] : available.filter(() => random() < 0.35);
      const id = `edit-${++seq}`;
      const rev = oracle.revision;
      const nextReset = oracleNextReset();
      const answer = changes.make(id, "budget.edit", PERSON, () => ({ settings: budgets.settingsFor(withEditedBudget(budgets.now(), budget, budget, chosen, there())) }), rev);
      savedPresses.push({ id, action: "budget.edit", revision: rev, answer });
      oracle.editBudget(id, budget, chosen, now, nextReset);
      undoable.push({ id, action: "budget.edit", at: now });
      counts["coverEdit"]!++;
      if (chosen.some((s) => s.kind === "thread-group")) counts["groupCover"]!++;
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
      const budget = budgetFor(budgets.now().division, { owner: labels.labelOf(ws, thread.id).owner.value });
      const run = random() < 0.5 ? null : `loan-run-${++seq}`;
      claims.make({ workspace: ws, thread: thread.id, run, after: null }, { budget: standings.now.combined.paths.get(budget) ?? UNASSIGNED_BUDGET, aside: { slice: null, usd: 10, release: null } });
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
    lastReadAt = now;
    pools.pass();
    check(`after pass ${step}`, true);
    for (let k = 0; k < 5; k++) {
      act();
      check(`after act ${step}.${k}`, false);
      // Keep the same second often so consecutive actions (undo + remove, join + remove, remove + rejoin) share a timestamp,
      // and advance by seconds/minutes otherwise so undos also cross interval boundaries.
      if (random() < 0.45) {
        counts["sameSecond"]!++;
      } else {
        now = Math.min(now + Math.floor(random() * 4 * MINUTE), END - INTERVAL);
      }
    }
  }
  now = END;
  await pools.read();
  lastReadAt = now;
  pools.pass();
  check("final", true);
  assert.ok(store.periodsOf(LIMIT).length >= 2, `expected at least 2 settled weeks, got ${store.periodsOf(LIMIT).length}`);
  return counts;
}

const SEEDS = (process.env["SEEDS"] ?? "188,248,287,292").split(",").map(Number);
const totals: Record<string, number> = {};

suite("random multi-week workspace sequences against plain oracle", { concurrency: 6 }, () => {
  for (const seed of SEEDS) {
    test(`removals, rejoins, undos, covers, unregistered keys, and loan claims match oracle (seed ${seed})`, async () => {
      const counts = await play(seed);
      for (const [k, v] of Object.entries(counts)) totals[k] = (totals[k] ?? 0) + v;
      if (process.env["SEEDS"] !== undefined) console.log(`seed ${seed}: ${JSON.stringify(counts)}`);
    });
  }
});

test("all random workspace scenarios exercised every kind of event", { skip: process.env["SEEDS"] !== undefined }, () => {
  for (const key of ["remove", "hold", "rejoin", "pendingJoin", "activatePending", "undoOk", "undoRefused", "coverEdit", "groupCover", "takeUnregKey", "label", "loanClaim", "loanRemoved", "sameSecond", "stale", "repeat"]) {
    assert.ok((totals[key] ?? 0) >= 1, `${key} never happened (${JSON.stringify(totals)})`);
  }
});
