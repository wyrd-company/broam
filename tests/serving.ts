import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseSync } from "node:sqlite";
import { loadService } from "../src/configuration/service.ts";
import type {
  BudgetsPage,
  ChangeSetApplied,
  ChangeSetSaved,
  Choices,
  EnvironmentsPage,
  JoinAnswer,
  OpenBudget,
  Operation,
  PeopleActions,
  ProviderColumn,
  Refusal,
  Rules,
} from "../src/interface/http-api.generated.ts";
import { DAY, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { Service } from "../src/service.ts";
import type { EventSink } from "../src/sources/nats.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import type { OpenRelease } from "../src/allowances/releases.ts";
import type { LaunchLookup } from "../src/starts/types.ts";
import { Store, type SettledPeriod } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
import { assertDefined, assertResult } from "./definition.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { T3CodeStandIn, type StandInThread } from "./stand-ins/t3code.ts";
import { XolotlStandIn } from "./stand-ins/xolotl.ts";
import { setOldLimit } from "./old-limits.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

/** Builds a full 0.3 `Rules` object with defaults for omitted fields. */
export const rules = (partial: Partial<Rules> = {}): Rules => ({
  "work-types": [],
  "thread-groups": [],
  repos: [],
  projects: [],
  workspaces: [],
  operator: null,
  ...partial,
});

/** What the Budgets page with each of its open budget details, choices, and the Environments page have together. */
export interface Overview
  extends Omit<BudgetsPage, "environments" | "providers">,
    Pick<Choices, "closed-budgets" | "work-types" | "old-limits" | "thread-groups" | "operators" | "workflows">,
    Pick<EnvironmentsPage, "unjoined" | "join-command" | "unread-providers">,
    Pick<OpenBudget, "held-threads"> {
  readonly overrides: OpenBudget["overrides"];
  readonly workspaces: readonly (EnvironmentsPage["environments"][number] &
    Pick<Choices["environments"][number], "budget"> & {
      readonly projects: Choices["environments"][number]["projects"];
    })[];
  readonly resets: ProviderColumn["resets"];
  readonly models: ProviderColumn["models"];
  readonly "accounts-left-out": readonly { readonly provider: { readonly id: string; readonly name: string }; readonly accounts: number }[];
}

type Ask = <Action extends keyof PeopleActions>(
  action: Action,
  payload: PeopleActions[Action]["payload"],
) => Promise<{ readonly result?: PeopleActions[Action]["result"]; readonly refused?: Refusal }>;

/** Puts an overview together from the 0.3 People actions that have its parts. */
export async function overviewOf(ask: Ask): Promise<Overview> {
  const result = async <Action extends keyof PeopleActions>(action: Action, payload: PeopleActions[Action]["payload"]): Promise<PeopleActions[Action]["result"]> => {
    const { result: found, refused } = await ask(action, payload);
    return found ?? assert.fail(JSON.stringify(refused));
  };
  const { environments: _, providers, ...page } = await result("budgets", {});
  const allBudgetIds = page.budgets.map(({ id }) => id);
  const rows = new Map(
    (await Promise.all(allBudgetIds.map(async (id) => [id, (await ask("budget", { budget: id })).result] as const))).flatMap(([id, row]) =>
      row === undefined ? [] : [[id, row]],
    ),
  );
  const heldThreads = [...rows.values()].flatMap((row) => row["held-threads"]);
  const numberOf = ({ id }: OpenBudget["overrides"][number]): number => Number(id.split("-").at(-1));
  const overrides = [...rows.values()]
    .flatMap((row) => row.overrides)
    .toSorted((one, other) => numberOf(other) - numberOf(one));
  const [offered, there] = [await result("choices", {}), await result("environments", {})];
  return {
    ...page,
    "closed-budgets": offered["closed-budgets"],
    "held-threads": heldThreads,
    overrides,
    "work-types": offered["work-types"],
    "old-limits": offered["old-limits"],
    "thread-groups": offered["thread-groups"],
    operators: offered.operators,
    workflows: offered.workflows,
    workspaces: there.environments.flatMap((one) =>
      offered.environments
        .filter(({ id }) => id === one.id)
        .map((other) => ({ ...one, budget: other.budget, projects: other.projects })),
    ),
    unjoined: there.unjoined,
    "join-command": there["join-command"],
    "unread-providers": there["unread-providers"],
    resets: providers.flatMap(({ resets }) => resets),
    models: providers.flatMap(({ models }) => models),
    "accounts-left-out": providers.flatMap(({ id, name, "accounts-left-out": accounts }) => (accounts === 0 ? [] : [{ provider: { id, name }, accounts }])),
  };
}

/** Broam with stand-ins for everything around it, on a clock that the test holds or on the real one, and one workspace that has joined. Every answer is checked against the 0.3 definition. */
export class Serving {
  /** With the real clock, Broam also asks for what is new by itself. */
  readonly clock: { now: Seconds };
  /** Optional offset in seconds added to the live clock (so live tests can cross 5-minute boundaries deterministically). */
  clockOffset: Seconds = 0;
  readonly #isLive: boolean;
  #isRunning = false;
  /** What Broam logged. */
  readonly said: string[] = [];
  /** Optional override of the 15-second ask-turn waiting hold delay (in ms) for fast deterministic tests. */
  askHoldAfter: number | undefined;
  /** Optional override of the 60-second workspace catch-up window (in ms) for fast deterministic tests. */
  catchUpMs: number | undefined;
  /** Optional override of the 100 ms for which reports of provider instances wait for each other. On a clock that the test holds they do not wait, so that no review comes between two of its steps. */
  togetherMs: number | undefined;
  readonly kiroshi = new KiroshiStandIn();
  readonly box = new T3CodeStandIn("build-box");
  xolotl!: XolotlStandIn;
  broam!: Service;
  token = "";
  launch: LaunchLookup = () => null;
  /** What those launches may use, which has to be set before Broam decides anything. */
  released: readonly OpenRelease[] = [];
  events: EventSink | undefined = undefined;
  eventRetryMs: number | undefined = undefined;
  natsUrl: string | undefined = undefined;
  natsCredentialsFile: string | undefined = undefined;
  /** Non-error log entries emitted by Broam (`system: text`). */
  readonly noted: string[] = [];
  readonly #log = {
    good: (system: string, text: string) => void this.noted.push(`${system}: ${text}`),
    bad: (system: string, text: string) => void this.said.push(`${system}: ${text}`),
    plain: (system: string, text: string) => void this.noted.push(`${system}: ${text}`),
  };
  readonly #folder = mkdtempSync(join(tmpdir(), "broam-serving-"));
  readonly #used = new Map<string, number>();

  private constructor(isLive: boolean) {
    this.#isLive = isLive;
    if (!isLive) this.togetherMs = 0;
    const serving = this;
    this.clock = isLive ? { get now() { return Math.floor(Date.now() / 1000) + serving.clockOffset; } } : { now: MONDAY };
  }

  /** `prepare` puts in what was before Broam starts for the first time. */
  static async start(isLive = false, prepare: (serving: Serving) => void = () => undefined): Promise<Serving> {
    const serving = new Serving(isLive);
    await Promise.all([serving.kiroshi.start(), serving.box.start()]);
    serving.xolotl = await XolotlStandIn.start(() => serving.clock.now);
    serving.xolotl.keys.set("xol_box", "agents/build-box");
    serving.#configure("127.0.0.1:0");
    writeFileSync(join(serving.#folder, "key"), serving.xolotl.key);
    if (isLive) serving.#beginWeeks();
    prepare(serving);
    serving.#configure("127.0.0.1:0");
    await serving.restart();
    // A hook finds Broam where it was, also after a restart.
    if (isLive) serving.#configure(serving.broam.url.replace("http://", ""));
    serving.token = (await serving.join()).token;
    await serving.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "broam-hook-setup", "waits-for": 2000, trial: true });
    return serving;
  }

  #configure(listen: string): void {
    const nats = this.natsUrl === undefined ? "" : `nats:\n  url: ${this.natsUrl}\n${this.natsCredentialsFile === undefined ? "" : `  credentials: {file: ${this.natsCredentialsFile}}\n`}`;
    writeFileSync(join(this.#folder, "config.yml"), `xolotl:\n  url: ${this.xolotl.url}\n  key: {file: key}\nkiroshi:\n  url: ${this.kiroshi.url}\n${nats}listen-address: ${listen}\nstate-dir: data\n`);
  }

  /** Every provider's week is under way, and three days are left of it. */
  #beginWeeks(): void {
    const { now } = this.clock;
    const resetsAt = now + 3 * DAY + 17;
    for (const provider of ["claude", "codex"]) this.xolotl.reads.push({ at: now - 60, provider, windows: [{ name: "7d", used: 10, resetsAt, length: WEEK }] });
    this.box.limits = { readAt: now - 60, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 10, resetsAt }] };
  }

  /** Stops Broam alone. `restart` brings it back. */
  async halt(): Promise<void> {
    if (this.#isRunning) await this.broam.stop();
    this.xolotl.holds.left();
    this.#isRunning = false;
  }

  async restart(): Promise<void> {
    await this.halt();
    this.broam = await Service.start(loadService({ arguments: ["--config", join(this.#folder, "config.yml")], environment: {}, folder: this.#folder, home: this.#folder }), {
      log: this.#log,
      now: () => this.clock.now,
      runs: this.#isLive,
      isApart: this.#isLive,
      ...(this.askHoldAfter === undefined ? {} : { askHoldAfter: this.askHoldAfter }),
      ...(this.catchUpMs === undefined ? {} : { catchUpMs: this.catchUpMs }),
      ...(this.togetherMs === undefined ? {} : { togetherMs: this.togetherMs }),
      launch: (id) => this.launch(id),
      released: () => this.released,
      ...(this.events === undefined ? {} : { events: this.events }),
      ...(this.eventRetryMs === undefined ? {} : { eventRetryMs: this.eventRetryMs }),
    });
    this.#isRunning = true;
    // A connection from before is not used again once it is known to have ended.
    await until(() => fetch(`${this.broam.url}/healthz`).then(({ ok }) => ok, () => false));
  }

  /** Every week that is settled, as Broam's file has it. */
  settled(window = "7d"): SettledPeriod[] {
    const store = new Store(join(this.#folder, "data"), "read");
    const periods = store.periodsOf({ provider: "claude", account: "claude-1", window });
    store.close();
    return periods;
  }

  /** How many T3 Code sessions Broam currently keeps for a workspace in `broam.db`. */
  sessionsOf(workspace: string): number {
    const db = new DatabaseSync(join(this.#folder, "data", "broam.db"), { readOnly: true });
    const count = db.prepare("SELECT count(*) AS count FROM joining WHERE workspace = ?").get(workspace)!["count"] as number;
    db.close();
    return count;
  }

  /** Has a limit by type of work that a person set in Broam 0.1, on every pool or on one. */
  async oldLimit(type: string, share: number, pool: string | null = null): Promise<void> {
    const store = new Store(join(this.#folder, "data"), "write");
    setOldLimit(store, this.clock.now, type, share, pool);
    store.close();
    await this.broam.look();
  }

  /** US dollars that one percent of a week takes, where nothing that was used says it. */
  learnsAs = 10;
  /** The same by provider, for a test that wants it known before the first budget is made. */
  learnsBy: Readonly<Record<string, number>> = {};
  /** Whether no budget lends, for a test of what fits into a share. Half of what others leave would be lent at once. */
  keepsShares = false;
  /** Has Broam know already what one percent of each week that it has found takes, as after weeks of use. Until it does, no budget closes. */
  async learn(usd = this.learnsAs, provider = "%"): Promise<void> {
    const db = new DatabaseSync(join(this.#folder, "data", "broam.db"));
    db.prepare("UPDATE usage_limit SET learned = ? WHERE learned IS NULL AND length > ? AND provider LIKE ?").run(JSON.stringify({ since: 0, stretches: [usd], low: [] }), DAY, provider);
    db.close();
    await this.broam.look();
  }

  /** Registers a direct legacy 0.2 owner path alias for a 0.3 budget ID (as created by migration from 0.2). */
  alias(legacyOwner: string, budgetId: string): void {
    const db = new DatabaseSync(join(this.#folder, "data", "broam.db"));
    try {
      db.prepare("INSERT OR REPLACE INTO budget_alias (legacy_owner, budget_id, is_direct) VALUES (?, ?, 1)").run(legacyOwner, budgetId);
    } finally {
      db.close();
    }
  }

  /** The ID of a budget by its legacy owner path or current active name. */
  budgetId(nameOrPath: string): string {
    const db = new DatabaseSync(join(this.#folder, "data", "broam.db"), { readOnly: true });
    try {
      const alias = db.prepare("SELECT budget_id FROM budget_alias WHERE legacy_owner = ?").get(nameOrPath) as { budget_id: string } | undefined;
      if (alias !== undefined) return alias.budget_id;
      const byName = db.prepare("SELECT id FROM budget WHERE name = ? AND closed_at IS NULL").get(nameOrPath) as { id: string } | undefined;
      if (byName !== undefined) return byName.id;
      const any = db.prepare("SELECT id FROM budget WHERE name = ?").get(nameOrPath) as { id: string } | undefined;
      if (any !== undefined) return any.id;
      throw new Error(`No budget found for ${nameOrPath}`);
    } finally {
      db.close();
    }
  }

  /** What Broam keeps of turns. It has to be halted, because it has that file alone. */
  turns(): TurnStore {
    return new TurnStore(join(this.#folder, "data"));
  }

  /** The folder where Broam keeps its SQLite stores. */
  dataDir(): string {
    return join(this.#folder, "data");
  }

  async stop(): Promise<void> {
    await this.halt();
    await Promise.all([this.xolotl.stop(), this.box.stop(), this.kiroshi.stop()]);
    rmSync(this.#folder, { recursive: true, force: true });
  }

  /** Has a server join, with the key that its coding agents use at the gateway. */
  join(box = this.box, key = "xol_box"): Promise<JoinAnswer> {
    return this.automation("POST", "/v1/workspaces", { server: { id: box.id, name: box.name }, addresses: [box.url], "pairing-code": box.pairingCode(), "client-keys": [{ sha256: createHash("sha256").update(key).digest("hex"), "coding-agents": ["claude-code", "codex"] }] });
  }

  /** Asks as something in the workspace. `path` is that of the definition, and `parts` fill it in. */
  async automation<Answer>(method: string, path: string, body?: unknown, parts: Record<string, string> = {}, status = 200, token = this.token, query = ""): Promise<Answer> {
    const there = path.replaceAll(/\{(\w+)\}/gu, (_, name: string) => encodeURIComponent(parts[name]!));
    const answer = await fetch(`${this.broam.url}${there}${query}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (status === 204) {
      const raw = await answer.text();
      assert.equal(answer.status, 204, raw);
      assert.equal(raw, "");
      return undefined as Answer;
    }
    const read = (await answer.json()) as Answer;
    assert.equal(answer.status, status, JSON.stringify(read));
    assertDefined(method, path, answer.status, read);
    return read;
  }

  /** What a person's call gives, or why it is refused. */
  async asked<Action extends keyof PeopleActions>(action: Action, payload: PeopleActions[Action]["payload"], changed?: Record<string, unknown>): Promise<{ readonly result?: PeopleActions[Action]["result"]; readonly refused?: Refusal }> {
    const answer = await fetch(`${this.broam.url}/v1/people`, this.kiroshi.signed(action, payload, changed));
    const read = (await answer.json()) as { readonly result?: PeopleActions[Action]["result"]; readonly refused?: Refusal };
    assertDefined("POST", "/v1/people", answer.status, read);
    if (read.result !== undefined) assertResult(action, read.result);
    return read;
  }
  async person<Action extends keyof PeopleActions>(action: Action, payload: PeopleActions[Action]["payload"], changed?: Record<string, unknown>): Promise<PeopleActions[Action]["result"]> {
    const { result, refused } = await this.asked(action, payload, changed);
    return result ?? assert.fail(JSON.stringify(refused));
  }
  /** Everything that a person sees of the present week, from each of the answers that have it. */
  overview(changed?: Record<string, unknown>): Promise<Overview> {
    return overviewOf((action, payload) => this.asked(action, payload, changed));
  }

  /** Stages a 0.3 Change Set as an operator draft. */
  async stage(
    operations: readonly Operation[],
    opts: { readonly rationale?: string; readonly changed?: Record<string, unknown> | undefined; readonly revision?: number; readonly id?: string } = {},
  ): Promise<ChangeSetSaved> {
    const hasCreate = operations.some(({ op }) => op === "budget.create");
    if (hasCreate) for (const [provider, usd] of Object.entries(this.learnsBy)) await this.learn(usd, provider);
    return this.person(
      "change-set.save",
      {
        "change-id": randomUUID(),
        ...(opts.id === undefined ? {} : { "change-set-id": opts.id }),
        ...(opts.revision === undefined ? {} : { "expected-cs-revision": opts.revision }),
        ...(opts.rationale === undefined ? {} : { rationale: opts.rationale }),
        operations: [...operations],
      },
      opts.changed,
    );
  }

  /** Stages and immediately applies a 0.3 Change Set as an operator. */
  async apply(
    operations: readonly Operation[],
    opts: { readonly rationale?: string; readonly changed?: Record<string, unknown> | undefined; readonly changeId?: string } = {},
  ): Promise<ChangeSetApplied> {
    const beforeIds = new Set((await this.person("budgets", {}, opts.changed)).budgets.map(({ id }) => id));
    const saved = await this.stage(operations, opts);
    const page = await this.person("budgets", {}, opts.changed);
    const applied = await this.person(
      "change-set.apply",
      {
        "change-id": opts.changeId ?? randomUUID(),
        "change-set-id": saved["change-set"].id,
        "expected-cs-revision": saved["change-set"].revision,
        "expected-division-revision": page["division-revision"],
      },
      opts.changed,
    );
    if (this.keepsShares && operations.some(({ op }) => op === "budget.create")) {
      const afterBudgets = (await this.person("budgets", {}, opts.changed)).budgets;
      const createdIds = afterBudgets.map(({ id }) => id).filter((id) => !beforeIds.has(id));
      const disableOps: Operation[] = [
        { op: "budget.update", budget: "bdg_unassigned", lends: false },
        ...createdIds.map((budget): Operation => ({ op: "budget.update", budget, lends: false })),
      ];
      const nextSaved = await this.stage(disableOps, { rationale: "Disable lending", changed: opts.changed });
      const nextPage = await this.person("budgets", {}, opts.changed);
      await this.person(
        "change-set.apply",
        {
          "change-id": randomUUID(),
          "change-set-id": nextSaved["change-set"].id,
          "expected-cs-revision": nextSaved["change-set"].revision,
          "expected-division-revision": nextPage["division-revision"],
        },
        opts.changed,
      );
    }
    return applied;
  }

  /** Makes a direct 0.3 People mutation with an ID of its own. Fills in `revision` or `held-run` from the current view unless the caller names one. */
  async change<Action extends keyof PeopleActions>(
    action: Action,
    payload: Action extends "need.ask"
      ? (Omit<Extract<PeopleActions["need.ask"]["payload"], { readonly "held-run": string }>, "change-id" | "held-run"> & { readonly "held-run"?: string })
        | Omit<Extract<PeopleActions["need.ask"]["payload"], { readonly "message-id": string }>, "change-id">
      : Omit<PeopleActions[Action]["payload"], "change-id" | "revision" | "held-run"> &
          Partial<Pick<PeopleActions[Action]["payload"], Extract<"revision" | "held-run", keyof PeopleActions[Action]["payload"]>>>,
    id: string = randomUUID(),
    changed?: Record<string, unknown>,
  ): Promise<PeopleActions[Action]["result"]> {
    let extra: Record<string, unknown> = {};
    if (action === "need.ask" && !("message-id" in payload) && !("held-run" in payload)) {
      const ref = (payload as { readonly thread: { readonly workspace: string; readonly thread: string } }).thread;
      const view = await this.asked("thread", { thread: ref });
      extra = { "held-run": view.result?.["held-run"] ?? "missing-held-run" };
    }
    return this.person(action, { "change-id": id, ...extra, ...payload } as PeopleActions[Action]["payload"], changed);
  }

  /** Has threads work until a time, each at so many percent of Claude's week an hour. A thread's conversation has its name. */
  async work(to: Seconds, threads: Record<string, number>, { learns = true }: { readonly learns?: boolean } = {}): Promise<void> {
    for (let at = this.clock.now; at < to; at += INTERVAL) {
      for (const [thread, pace] of Object.entries(threads)) {
        const percent = (pace * INTERVAL) / 3600;
        this.xolotl.log.push({ at, client: "agents/build-box", session: sessionDigest("claude-code", thread), price: percent * 10 });
        this.#used.set("claude", (this.#used.get("claude") ?? 0) + percent);
      }
      this.read(Math.floor((this.#used.get("claude") ?? 0) + 1e-9), at + INTERVAL - MINUTE);
    }
    this.clock.now = to;
    await this.broam.look();
    if (learns) await this.learn();
    // Whose the conversations are is known once the threads were read.
    await until(async () => (await this.broam.look(), (await this.overview()).workspaces[0]!["without-thread-7d-usd"] === 0));
  }

  /** The provider begins a week. */
  reset(): void {
    this.#used.clear();
  }

  /** Has Xolotl read Claude's week. */
  read(used: number, at: Seconds): void {
    const week = MONDAY + Math.floor((at - MONDAY) / WEEK) * WEEK;
    this.xolotl.reads.push({ at, provider: "claude", windows: [{ name: "7d", used, resetsAt: week + WEEK, length: WEEK }] });
  }

  /** Simulates a failed/dropped background history write (`markNeedRun` / `recordNeedAnswer`) while halted: clears `ask_run`/`ask_began_at`/`answered_at`/`answer` in `broam.db` while `turns.db` retains its authoritative `question` row. */
  simulateLostNeedHistory(workspace: string, thread: string): void {
    const db = new DatabaseSync(join(this.#folder, "data", "broam.db"));
    try {
      db.prepare("UPDATE thread_need SET ask_run = NULL, ask_began_at = NULL, answered_at = NULL, answer = NULL WHERE workspace = ? AND thread = ?").run(workspace, thread);
    } finally {
      db.close();
    }
  }

  /** Has a thread somewhere in the workspace, and waits until Broam knows it. */
  async thread(id: string, rest: Partial<StandInThread> = {}): Promise<void> {
    this.box.setThread({ id, project: "shop", title: id, ranAt: this.clock.now, conversations: [{ driver: "claudeAgent", id }], ...rest });
    // T3 Code tells its changes in their order, so when Broam knows the one after this, it knows this.
    const next = randomUUID();
    this.box.setThread({ id: next, project: "shop", title: "" });
    await until(async () => (await this.asked("thread", { thread: { workspace: this.box.id, thread: next } })).result !== undefined);
  }
}
