// The made-up installation that the pictures of the user guides show. Broam's own service measures it, with the test
// suite's stand-ins for Xolotl, Kiroshi and T3 Code around it. Every name and figure is invented.
import { sessionDigest } from "../src/sources/sessions.ts";
import { setOldLimit } from "../tests/old-limits.ts";
import { Serving } from "../tests/serving.ts";
import { T3CodeStandIn, type StandInRun } from "../tests/stand-ins/t3code.ts";
import { MONDAY } from "../tests/told.ts";
import { until } from "../tests/until.ts";
import { Store } from "../src/store/store.ts";

const [MINUTE, HOUR, DAY] = [60, 3600, 86_400];
const WEEK = 7 * DAY;
/** How long each block of made-up work is. Shorter ones change no figure that shows. */
const BLOCK = 30 * MINUTE;
/** Friday, 5 March 2027, 16:00 UTC. */
export const NOW = MONDAY + 4 * DAY + 7 * HOUR;
const FINISHED_WEEKS = 4;
/** Turns and hooks go by the machine's clock, which shows a time of that Friday here. */
const real = Date.now;
let skew = 0;
const setClock = (seconds: number): void => void (skew = seconds * 1000 - real());
Date.now = () => real() + skew;
export const iso = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(".000", "");

const AGENTS = {
  claude: { driver: "claudeAgent", agent: "claude-code", provider: "claude", model: "claude-opus-5-6" },
  fable: { driver: "claudeAgent", agent: "claude-code", provider: "claude", model: "claude-fable-5-2" },
  codex: { driver: "codex", agent: "codex", provider: "codex", model: "gpt-6.2-sol" },
  gemini: { driver: "antigravity", agent: "antigravity", provider: "cloudcode-pa.googleapis.com", model: "gemini-3.8-flash" },
  others: { driver: "antigravity", agent: "antigravity", provider: "cloudcode-pa.googleapis.com", model: "claude-opus-5-6" },
} as const;
type On = keyof typeof AGENTS;
type Place = "studio" | "garden" | "night-runner";
/** When each limit's week begins after Monday 09:00 UTC. */
const STARTS: Readonly<Record<On, number>> = { claude: 0, fable: 0, codex: DAY + 4 * HOUR, gemini: -12 * HOUR, others: -12 * HOUR };

interface Work {
  readonly id: string;
  readonly title: string;
  readonly at: Place;
  readonly project: string;
  readonly on: On;
  readonly type?: string;
  readonly by?: string;
  readonly owner?: string;
  readonly isScheduled?: boolean;
  /** Percent of the limit's week that it uses: in each of four finished weeks, and then in this one until now. */
  readonly used: readonly [number, number, number, number, number];
}
const THREADS: readonly Work[] = [
  { id: "basket", title: "Keep the basket when somebody signs in", at: "studio", project: "storefront", on: "claude", type: "building", by: "Ana Lee", owner: "storefront/checkout-epic", used: [0, 14, 20, 26, 18] },
  { id: "payment", title: "Review the payment step", at: "studio", project: "storefront", on: "claude", type: "review", by: "Ben Okoro", owner: "storefront/checkout-epic", used: [0, 4, 8, 9, 9] },
  { id: "checkout-lead", title: "Lead the checkout epic", at: "studio", project: "storefront", on: "fable", type: "orchestration", by: "Ana Lee", owner: "storefront/checkout-epic", used: [0, 6, 14, 16, 12] },
  { id: "filters", title: "Filter the product list by size", at: "garden", project: "storefront", on: "claude", type: "building", by: "Ben Okoro", used: [26, 14, 9, 8, 5] },
  { id: "manual", title: "Rewrite the returns guide", at: "studio", project: "manual", on: "claude", type: "building", by: "Chidi Park", used: [11, 9, 6, 5, 3] },
  { id: "updates-c", title: "Update the storefront's packages", at: "night-runner", project: "maintenance", on: "claude", type: "dependency-updates", isScheduled: true, used: [7, 8, 7, 6, 4] },
  { id: "loose", title: "Try a new image format", at: "garden", project: "playground", on: "claude", by: "Chidi Park", used: [9, 7, 5, 6, 2] },
  { id: "search", title: "Index the product descriptions", at: "garden", project: "storefront", on: "codex", type: "building", by: "Ben Okoro", used: [22, 20, 17, 12, 5] },
  { id: "totals", title: "Test the totals in three currencies", at: "studio", project: "storefront", on: "codex", type: "building", by: "Ana Lee", owner: "storefront/checkout-epic", used: [0, 12, 18, 22, 11] },
  { id: "screens", title: "Describe the new screens", at: "studio", project: "manual", on: "codex", type: "building", by: "Chidi Park", used: [14, 9, 7, 6, 3] },
  { id: "updates-x", title: "Update the build images", at: "night-runner", project: "maintenance", on: "codex", type: "dependency-updates", isScheduled: true, used: [8, 9, 10, 10, 10] },
  { id: "pictures", title: "Sort the product pictures", at: "garden", project: "storefront", on: "gemini", type: "building", by: "Ben Okoro", used: [12, 16, 18, 15, 12] },
  { id: "words", title: "Check the manual's wording", at: "studio", project: "manual", on: "gemini", type: "review", by: "Chidi Park", used: [20, 18, 14, 16, 11] },
  { id: "second-look", title: "Take a second look at the checkout", at: "studio", project: "storefront", on: "others", type: "review", by: "Ana Lee", owner: "storefront/checkout-epic", used: [0, 10, 18, 24, 21] },
  { id: "proof", title: "Proofread the release page", at: "studio", project: "manual", on: "others", type: "review", by: "Chidi Park", used: [6, 8, 9, 7, 5] },
];
type Turned = Pick<Work, "id" | "title" | "at" | "project" | "on">;
/** Threads that Broam knows in this week, for the pictures of a thread's details. */
export const SHOWN = { open: "payment", held: "test-tools" };
/** What its budget, which never borrows, has nothing left for. */
const HELD: Turned = { id: "test-tools", title: "Update the test tools", at: "night-runner", project: "maintenance", on: "codex" };
/** Most work is done by day, and a little of it at night and at the weekend. */
const weightAt = (at: number): number => {
  const date = new Date(at * 1000);
  const isDay = date.getUTCHours() >= 7 && date.getUTCHours() < 19;
  return [0, 6].includes(date.getUTCDay()) ? 0.25 : isDay ? 1 : 0.15;
};
const weigh = (from: number, to: number): number => {
  let sum = 0;
  for (let at = from; at < to; at += BLOCK) sum += weightAt(at);
  return sum;
};

export class DocsWeek {
  readonly serving: Serving;
  readonly boxes: Readonly<Record<Place, T3CodeStandIn>>;
  readonly tokens = new Map<Place, string>();
  readonly #level = new Map<On, { week: number; used: number }>();
  #end = 0;

  private constructor(serving: Serving, boxes: Readonly<Record<Place, T3CodeStandIn>>) {
    this.serving = serving;
    this.boxes = boxes;
  }

  static async start(): Promise<DocsWeek> {
    setClock(NOW);
    const serving = await Serving.start(false, (one) => {
      (one.box as { name: string }).name = "studio";
      one.clock.now = MONDAY - FINISHED_WEEKS * WEEK;
      one.events = { ready: async () => undefined, publish: async () => undefined, close: async () => undefined };
    });
    const [garden, night] = await Promise.all(["garden", "night-runner"].map((name) => new T3CodeStandIn(name).start()));
    const made = new DocsWeek(serving, { studio: serving.box, garden: garden!, "night-runner": night! });
    made.tokens.set("studio", serving.token);
    for (const place of ["garden", "night-runner"] as const) {
      serving.xolotl.keys.set(`xol_${place}`, `agents/${place}`);
      made.tokens.set(place, (await serving.join(made.boxes[place], `xol_${place}`)).token);
    }
    return made;
  }

  async stop(): Promise<void> {
    await this.serving.stop();
    await Promise.all([this.boxes.garden.stop(), this.boxes["night-runner"].stop()].map((one) => one.catch(() => undefined)));
  }

  #clientOf(place: Place): string {
    return place === "studio" ? "agents/build-box" : `agents/${place}`;
  }
  ref(id: string): { readonly workspace: string; readonly thread: string } {
    return { workspace: this.boxes[(id === HELD.id ? HELD : THREADS.find((one) => one.id === id)!).at].id, thread: id };
  }

  #run({ id, on, isScheduled }: Work, rest: Partial<StandInRun> = {}): StandInRun {
    const { driver, model } = AGENTS[on];
    const at = this.serving.clock.now * 1000;
    return { id: `run-${id}`, status: "completed", askedAt: at, startedAt: at, endedAt: at + 60_000, model: { instance: driver, model }, conversation: id, message: `m-${id}`, ...(isScheduled === true ? { scheduledTaskId: "every-night" } : {}), ...rest };
  }

  /** Says what each thread is for, once Broam knows it. */
  async threads(): Promise<void> {
    for (const work of THREADS) this.boxes[work.at].setThread({ id: work.id, project: work.project, title: work.title, model: { instance: AGENTS[work.on].driver, model: AGENTS[work.on].model }, conversations: [{ driver: AGENTS[work.on].driver, id: work.id }], runs: [this.#run(work)] });
    await until(async () => (await this.serving.broam.look(), (await this.serving.person("threads", { threads: THREADS.map(({ id }) => this.ref(id)) })).threads.length === THREADS.length));
    for (const { id, at, type, by, owner } of THREADS) {
      if (type === undefined && by === undefined && owner === undefined) continue;
      await this.serving.automation("PUT", "/v1/threads/{thread}/label", { ...(type && { "work-type": type }), ...(by && { operator: by }), ...(owner && { owner }) }, { thread: id }, 200, this.tokens.get(at));
    }
  }

  /** Has everybody work until a time, with Broam looking on every six hours. */
  async work(to: number): Promise<void> {
    for (let at = this.serving.clock.now; at < to; ) {
      at = Math.min(to, at + 6 * HOUR);
      await this.#stretch(at);
    }
  }
  async #stretch(to: number): Promise<void> {
    const { xolotl, clock } = this.serving;
    const startOf = (on: On, at: number): number => { const first = MONDAY + STARTS[on]; return first + Math.floor((at - first) / WEEK) * WEEK; };
    const weights = new Map<string, number>();
    const totalFor = (on: On, start: number): number => {
      const key = `${on}:${start}`;
      const end = start + WEEK > NOW ? NOW : start + WEEK;
      if (!weights.has(key)) weights.set(key, weigh(start, end));
      return weights.get(key)!;
    };
    const percentOf = ({ on, used }: Pick<Work, "on" | "used">, start: number): number => used[FINISHED_WEEKS + Math.round((start - MONDAY - STARTS[on]) / WEEK)] ?? 0;
    const from = this.#end === 0 ? clock.now : this.#end;
    this.#end = to;
    for (let at = from; at < to; at += BLOCK) {
      const weight = weightAt(at);
      for (const on of Object.keys(STARTS) as On[]) {
        const start = startOf(on, at);
        const level = this.#level.get(on);
        if (level?.week !== start) this.#level.set(on, { week: start, used: 0 });
      }
      const add = (on: On, percent: number): void => void (this.#level.get(on)!.used += percent);
      for (const work of THREADS) {
        const start = startOf(work.on, at);
        // What has run into a closed budget goes no further.
        const percent = (percentOf(work, start) * weight) / totalFor(work.on, start);
        if (percent === 0) continue;
        const { agent, provider, model } = AGENTS[work.on];
        xolotl.log.push({ at, client: this.#clientOf(work.at), session: sessionDigest(agent, work.id), provider, model, price: percent * 10 });
        add(work.on, percent);
        // Fable's limit is half of Claude's week, and counts there as well.
        if (work.on === "fable") add("claude", percent / 2);
      }
      this.#read(at + BLOCK - MINUTE);
    }
    clock.now = to;
    this.read();
    await this.serving.broam.look();
    // Broam has it now, and the stand-in goes through all that it has for each answer.
    xolotl.log.splice(0, xolotl.log.findIndex(({ at }) => at >= to - DAY));
    xolotl.reads.splice(0, xolotl.reads.findIndex(({ at }) => at >= to - DAY));
  }

  readonly #window = (on: On, name: string, at: number) => ({ name, used: Math.floor((this.#level.get(on)?.used ?? 0) + 1e-9), resetsAt: this.#level.get(on)!.week + WEEK, length: WEEK, at });
  heldResets: NonNullable<Parameters<Serving["xolotl"]["reads"]["push"]>[0]["heldResets"]> = [];
  #read(at: number): void {
    const short = (used: number) => ({ name: "5h", used, resetsAt: at + 2 * HOUR, length: 5 * HOUR });
    this.serving.xolotl.reads.push(
      { at, provider: "claude", windows: [this.#window("claude", "7d", at), this.#window("fable", "7d-fable", at), short(31)], heldResets: this.heldResets },
      ...(this.#level.get("codex")!.week < MONDAY - FINISHED_WEEKS * WEEK ? [] : [{ at, provider: "codex", windows: [this.#window("codex", "7d", at), short(12)] }]),
    );
    const windows = (["gemini", "others"] as const).map((on) => { const { used, resetsAt } = this.#window(on, on, at); return { id: on === "gemini" ? "gemini-weekly" : "3p-weekly", minutes: WEEK / MINUTE, used, resetsAt }; });
    for (const box of Object.values(this.boxes)) box.setLimits({ readAt: at, windows });
  }
  /** Has every provider read a minute ago. */
  read(): void {
    this.#read(this.serving.clock.now - MINUTE);
  }

  /** The division of the week, as it came about over the finished weeks. */
  async history(): Promise<void> {
    const { serving, boxes } = this;
    const project = (place: Place, id: string) => ({ kind: "project", workspace: boxes[place].id, project: id }) as const;
    const share = (budget: string, percent: number) => serving.change("shares.save", { changes: [{ target: { kind: "budget", budget }, pool: null, share: percent }] });
    await this.threads();
    // The first readings say which limits there are.
    await this.work(MONDAY - FINISHED_WEEKS * WEEK + 2 * HOUR);
    await serving.change("budget.add", { budget: { name: "Storefront", product: null, share: 45, reserve: 10, covers: [project("studio", "storefront"), project("garden", "storefront")] } });
    await serving.change("budget.add", { budget: { name: "Docs", product: null, share: 25, covers: [project("studio", "manual")] } });
    await serving.change("budget.add", { budget: { name: "Dependency updates", product: null, share: 10, "never-borrows": true, covers: [{ kind: "work-type", "work-type": "dependency-updates" }] } });
    await this.work(MONDAY - 3 * WEEK + 2 * HOUR);
    await serving.change("budget.add", { budget: { name: "Checkout", product: "storefront", owner: "storefront/checkout-epic", share: 20, covers: [] } });
    await this.work(MONDAY - 2 * WEEK + 2 * HOUR);
    await share("docs", 15);
    await share("storefront", 50);
    await share("storefront/checkout-epic", 30);
    await this.work(NOW);
  }

  /** What the week has on Friday besides its use: an epic's estimate, a planned epic, a held thread and extra usage. */
  async friday(): Promise<void> {
    const { serving, boxes, tokens } = this;
    await this.asks();
    const work = (usd: number, finished: number) => [["claude", "building"], ["codex", "building"]].map(([provider, type], index) => ({ provider: provider as "claude" | "codex", "work-type": type!, usd: usd / (index + 1), "finished-usd": finished / (index + 1) }));
    await serving.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Checkout", tasks: 24, "finished-tasks": 17, work: work(420, 300) }, { product: "storefront", epic: "checkout-epic" }, 204);
    await serving.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Gift cards", tasks: 9, work: work(80, 0) }, { product: "storefront", epic: "gift-cards-epic" }, 204);
    await serving.change("ready.add", { item: { kind: "owner", owner: "docs" } });
    await serving.change("override.grant", { thread: this.ref("updates-x"), "provider-instance": "codex", model: "gpt-6.2-sol", amount: 1 });

    await this.#say(HELD, "dependency-updates");
    await this.turn(HELD);
    await until(async () => (await serving.broam.look(), (await serving.person("thread", { thread: { workspace: boxes[HELD.at].id, thread: HELD.id } })).state === "held"));
  }
  async #say({ id, at, project, title, on }: Turned, type: string): Promise<void> {
    const model = { instance: AGENTS[on].driver, model: AGENTS[on].model };
    this.boxes[at].setThread({ id, project, title, model, conversations: [{ driver: model.instance, id }], runs: [] });
    await until(async () => (await this.serving.person("threads", { threads: [{ workspace: this.boxes[at].id, thread: id }] })).threads.length === 1);
    await this.serving.automation("PUT", "/v1/threads/{thread}/label", { "work-type": type }, { thread: id }, 200, this.tokens.get(at));
  }

  /** A turn as T3 Code begins it, with the question of the hook unless that is gone. The gateway refuses one of a closed budget. */
  async turn({ id, at, project, title, on }: Turned, asks = true): Promise<void> {
    const { serving } = this;
    const [box, { driver, agent, model: name }] = [this.boxes[at], AGENTS[on]];
    const model = { instance: driver, model: name };
    const before = box.threads.get(id)?.runs ?? [];
    const thread = { id, project, title, model, conversations: [{ driver, id }] };
    const began = Date.now();
    const run: StandInRun = { id: `run-${id}-${before.length}`, status: "running", askedAt: began, startedAt: began, endedAt: null, model, conversation: id, message: `m-${id}-${before.length}`, hasWorked: !asks };
    box.setThread({ ...thread, runs: [...before, run] });
    await until(async () => (await serving.person("thread", { thread: { workspace: box.id, thread: id } })).running);
    if (asks) await serving.automation("POST", "/v1/turns", { "coding-agent": agent, conversation: id, thread: id, model: name, "waits-for": 2000 }, {}, 200, this.tokens.get(at));
    const isHeld = serving.xolotl.holds.held.includes(sessionDigest(agent, id));
    box.setThread({ ...thread, runs: [...before, { ...run, endedAt: Date.now(), ...(isHeld ? { status: "failed", failure: { class: "usage_limit", message: "Held by Broam", resetsAt: null } } : { status: "completed" }) }] });
    await until(async () => !(await serving.person("thread", { thread: { workspace: box.id, thread: id } })).running);
  }

  /** Each agent has asked at some time of the day. */
  async asks(): Promise<void> {
    const asked: readonly [Place, On, number][] = [["garden", "codex", 7 * HOUR], ["studio", "gemini", 3 * HOUR], ["garden", "claude", 90 * MINUTE], ["night-runner", "codex", 41 * MINUTE], ["night-runner", "claude", 32 * MINUTE], ["studio", "codex", 19 * MINUTE], ["garden", "gemini", 12 * MINUTE], ["studio", "claude", 4 * MINUTE]];
    for (const [at, on, before] of asked) {
      setClock(NOW - before);
      await this.turn({ id: `${at}-${on}`, at, on, project: "storefront", title: "Say hello" });
    }
    setClock(NOW);
  }

  /** What needs a person: a reset to claim, a hook that is gone, an environment out of reach and a limit from Broam 0.1. */
  async needs(): Promise<void> {
    const { serving, boxes } = this;
    const store = new Store(serving.dataDir(), "write");
    setOldLimit(store, serving.clock.now, "documentation", 5);
    store.close();
    this.heldResets = [{ expiresAt: serving.clock.now + 20 * HOUR, count: 1, refills: ["7d-fable"], givesBackWeekly: true }];
    this.read();
    await serving.broam.look();
    const silent: Turned = { id: "silent", at: "garden", project: "storefront", on: "codex", title: "Translate the size table" };
    for (const before of [5 * HOUR, 3 * HOUR, HOUR]) {
      setClock(NOW - before);
      await this.turn(silent, false);
    }
    setClock(NOW);
  }
}

/** An installation on its first day: one environment with two projects has joined, and nobody has set a budget. */
export async function emptyInstallation(): Promise<Serving> {
  setClock(NOW);
  const serving = await Serving.start(false, (one) => {
    (one.box as { name: string }).name = "build-box";
    one.clock.now = NOW;
  });
  const at = NOW - MINUTE;
  const week = (used: number) => ({ name: "7d", used, resetsAt: NOW + 5 * DAY, length: WEEK });
  serving.xolotl.reads.push({ at, provider: "claude", windows: [week(2)] }, { at, provider: "codex", windows: [week(0)] });
  serving.box.setLimits({ readAt: at, windows: ["gemini-weekly", "3p-weekly"].map((id) => ({ id, minutes: WEEK / MINUTE, used: 0, resetsAt: NOW + 5 * DAY })) });
  for (const project of ["storefront", "api"]) serving.box.setThread({ id: project, project, title: "Review the checkout totals", ranAt: at, conversations: [{ driver: "claudeAgent", id: project }] });
  await until(async () => (await serving.broam.look(), (await serving.person("budgets", {})).division.pools.length === 4));
  return serving;
}
