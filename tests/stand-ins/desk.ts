import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { text as read } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import { goesOn, isAnswer, printed, questionOf, WAITS, type Moment } from "../../src/hook/hook.ts";
import { until } from "../until.ts";
import { latestExecuted, type Dispatched, type StandInRun, type StandInThread, type T3CodeStandIn } from "./t3code.ts";

const HOOK = new URL("../../src/hook/main.ts", import.meta.url).pathname;
export const PROVIDER_FAILED = "The provider closed the connection";
export const PROVIDERS_OWN = "You've reached your weekly limit";
export type Agent = "claude-code" | "codex" | "antigravity";
const MODELS = { "claude-code": { instance: "claudeAgent", model: "claude-opus-5-6" }, codex: { instance: "codex", model: "gpt-6.2-sol" }, antigravity: { instance: "antigravity", model: "gemini-3.8-flash" } } as const;
const AGENT_BY_INSTANCE: Readonly<Record<string, Agent>> = { claudeAgent: "claude-code", codex: "codex", antigravity: "antigravity" };

/** What a coding agent does in one turn. */
export interface Script {
  /** How long the provider takes for each of its requests, in milliseconds. */
  readonly requests?: readonly number[];
  /** How long a tool runs between two of them, or what it waits for. */
  readonly tool?: number | Promise<void>;
  /** How long the request takes with which T3 Code asks for a suggestion once the turn is over. */
  readonly suggests?: number;
  /** Whether it begins with a compaction, before its hook. */
  readonly compacts?: boolean;
  /** Whether the provider refuses its first request, by its own limit. */
  readonly isLimited?: boolean;
  /** Whether the provider fails after its first request. */
  readonly fails?: boolean;
  /** Whether the turn fails on provider startup before its hook or any request, holding any remaining queue. */
  readonly failsOnStart?: boolean;
  /** What T3 Code waits for before it hands the run to the coding agent, as it does for a script that prepares the thread's folder. */
  readonly prepares?: Promise<void>;
  /** Custom message ID (e.g. a start's message ID). */
  readonly messageId?: string;
  /** Who began the message. */
  readonly createdBy?: "user" | "agent" | "system";
  /** Scheduled task ID when a scheduled task began it. */
  readonly scheduledTaskId?: string;
  /** Model override for sending a message on another provider/model. */
  readonly model?: { readonly instance: string; readonly model: string };
  /** Assistant reply text emitted on this run. */
  readonly reply?: string;
  /** Whether the scripted turn executes tools (also set automatically when `requests` has more than one request). */
  readonly usedTools?: boolean;
  /** Optional pause right before the coding agent runs its end hook (`Stop` / `PostInvocation`). */
  readonly beforeEnd?: Promise<void>;
}
type Mutable<Value> = { -readonly [Name in keyof Value]: Value[Name] };
interface Thread extends Pick<StandInThread, "project" | "parent"> {
  readonly id: string;
  agent: Agent;
  model: { readonly instance: string; readonly model: string };
  readonly conversations: Map<Agent, string>;
  runs: Mutable<StandInRun>[];
  isArchived: boolean;
  suggestion: AbortController | undefined;
}

/**
 * Stands in for T3 Code's work on its threads, with the coding agents that it runs: a message begins a run or waits in
 * the queue, the coding agent runs its hook and then sends its requests to the gateway, and a refusal ends the run as
 * each of them reports it. It follows what the trials in T3 Code showed.
 */
export class Desk {
  /** The notes that each model was given, by the run. */
  readonly notes = new Map<string, string>();
  /** What Claude Code said in the conversation of a run that was refused, by the run. T3 Code shows it there and not as the reason of the failure. */
  readonly said = new Map<string, string>();
  /** The requests that Antigravity sent to its provider, by the run. */
  readonly antigravity: string[] = [];
  /** What came of each command that a client sent, by its ID. */
  readonly commands = new Map<string, string | null>();
  readonly dispatched: Dispatched[] = [];
  /** How often each hook ran, as "<moment> <thread>". */
  readonly hooks: string[] = [];
  /** How long T3 Code takes to know the conversation of a new Codex thread. */
  learnsLate = 0;
  /** How much of its two seconds a hook needs before it can ask. */
  startsFor = 0;
  /** How long a hook's HTTP question takes on its way to Broam (or a function returning ms per call). */
  hookTransit: number | (() => number) = 0;
  /** Whether the coding agents start the real hook command. It takes long to start, so most tests call what is in it. */
  startsCommand = false;
  /** The coding agents whose providers refuse everything, by their own limits. */
  readonly limited = new Set<Agent>();
  /** Whether such a command took too long to start, so that its turn went ahead. */
  isTooBusy = false;
  /** The coding agents whose hook asks at another address than Broam's, or is gone when that is `null`. */
  readonly asksElsewhere = new Map<Agent, string | null>();
  /** Optional callback providing the assistant's reply for a run (given the hook note, if any). */
  nextReply: ((threadId: string, run: StandInRun, note: string | undefined) => string | undefined) | undefined;
  /** Optional callback attaching a `Script` to a Broam-dispatched command (e.g. to pause an ask run before `end`). */
  onDispatchedScript: ((sent: Dispatched) => Script) | undefined;
  /** Optional callback invoked right before a hook call fires, for testing races between thread inspections and hooks. */
  onBeforeHook: ((moment: Moment, threadId: string, runId: string) => Promise<void> | void) | undefined;
  /** Optional callback invoked right after a hook call returns. */
  onAfterHook: ((moment: Moment, threadId: string, runId: string) => Promise<void> | void) | undefined;
  readonly #box: T3CodeStandIn;
  readonly #hookAt: { readonly home: string; readonly broam: string; readonly token: string };
  readonly #gateway: string;
  readonly #key: string;
  readonly #threads = new Map<string, Thread>();
  readonly #scripts = new Map<string, Script>();
  readonly #turns = new Set<Promise<void>>();

  /** `hook` says where the settings of the hook are and what they say, `gateway` is Xolotl's address, and `key` the client key that the coding agents use there. */
  constructor(box: T3CodeStandIn, hook: { readonly home: string; readonly broam: string; readonly token: string }, gateway: string, key: string) {
    this.#box = box;
    this.#hookAt = hook;
    this.#gateway = gateway;
    this.#key = key;
    box.onDispatch = (sent) => this.#take(sent);
  }

  open(id: string, agent: Agent, rest: Pick<StandInThread, "project" | "parent"> & { readonly model?: string; readonly conversation?: string } = {}): void {
    const base = MODELS[agent];
    const model = rest.model === undefined ? base : { instance: base.instance, model: rest.model };
    this.#threads.set(id, { id, agent, model, conversations: new Map([[agent, rest.conversation ?? randomUUID()]]), runs: [], isArchived: false, suggestion: undefined, ...(rest.project === undefined ? {} : { project: rest.project }), ...(rest.parent === undefined ? {} : { parent: rest.parent }) });
    this.#show(id);
  }

  runs(id: string): readonly StandInRun[] {
    return this.#threads.get(id)!.runs;
  }
  run(id: string, run: string): StandInRun {
    return this.runs(id).find((one) => one.id === run)!;
  }
  conversation(id: string, agent?: Agent): string {
    const thread = this.#threads.get(id)!;
    const which = agent ?? thread.agent;
    return thread.conversations.getOrInsertComputed(which, () => randomUUID());
  }
  model(id: string): { readonly instance: string; readonly model: string } {
    return this.#threads.get(id)!.model;
  }
  archive(id: string): void {
    this.#threads.get(id)!.isArchived = true;
    this.#show(id);
  }
  unarchive(id: string): void {
    this.#threads.get(id)!.isArchived = false;
    this.#show(id);
  }

  /** A person sends a message. It begins a run, or waits in the queue for the one in progress. */
  send(id: string, script: Script = {}, text?: string): string {
    const thread = this.#threads.get(id)!;
    if (script.model !== undefined) {
      const nextAgent = AGENT_BY_INSTANCE[script.model.instance];
      if (nextAgent !== undefined) thread.agent = nextAgent;
      thread.model = script.model;
    }
    return this.#add(
      thread,
      script.messageId ?? `message-${randomUUID()}`,
      { ...(text === undefined ? {} : { text }), ...(script.createdBy === undefined ? {} : { createdBy: script.createdBy }), ...(script.scheduledTaskId === undefined ? {} : { scheduledTaskId: script.scheduledTaskId }) },
      script,
    );
  }
  /** A person presses Continue. */
  resume(id: string): string {
    const thread = this.#threads.get(id)!;
    return this.#add(thread, `message-${randomUUID()}`, { continues: latestExecuted(thread.runs)!.id });
  }
  /** T3 Code starts again while a thread is idle. Every message that waits is held from then on, until a person sends something or lets the queue go on. */
  restart(id: string): void {
    const thread = this.#threads.get(id)!;
    const last = latestExecuted(thread.runs);
    this.#holdQueue(thread, last?.failure?.message ?? "T3 Code started again");
    this.#show(id);
  }
  /** A person takes every message out of the queue. */
  empty(id: string): void {
    for (const run of this.#threads.get(id)!.runs) if (run.status === "queued") Object.assign(run, { status: "cancelled", endedAt: Date.now(), isHeld: false });
    this.#show(id);
  }
  /** A person takes one queued message out of the queue without touching other queued messages. */
  cancelQueued(id: string, runId: string): void {
    const run = this.#threads.get(id)!.runs.find((one) => one.id === runId && one.status === "queued");
    if (run !== undefined) Object.assign(run, { status: "cancelled", endedAt: Date.now(), isHeld: false });
    this.#show(id);
  }
  /** Cancels a preparing run before it starts (no hook, `startedAt` stays `null`). */
  cancelPreparing(id: string, runId: string): void {
    const run = this.#threads.get(id)!.runs.find((one) => one.id === runId && one.status === "preparing");
    if (run !== undefined) Object.assign(run, { status: "cancelled", endedAt: Date.now(), isHeld: false });
    this.#show(id);
  }
  /** A person lets the queue go on. */
  resumeQueue(id: string): void {
    this.#take({ type: "queue.resume", commandId: randomUUID(), threadId: id, messageId: "", text: "", creationSource: "web" });
  }
  /** Starts the next queued message directly (as when T3 Code releases a queued turn), returning its run ID or `null`. */
  startQueued(id: string): string | null {
    const thread = this.#threads.get(id)!;
    if (thread.runs.some(({ status }) => status === "running" || status === "preparing")) return null;
    for (const one of thread.runs) if (one.isHeld) one.isHeld = false;
    const next = thread.runs.find(({ status }) => status === "queued");
    if (next === undefined) return null;
    this.#start(thread, next);
    return next.id;
  }
  /** T3 Code resumes a thread by itself once its limit is said to be over. It lets nothing follow that waits in the queue. */
  resumeItself(id: string): string {
    const thread = this.#threads.get(id)!;
    return this.#add(thread, `limit-resume-${randomUUID()}`, { continues: latestExecuted(thread.runs)!.id, text: "Continue where you left off." }, {}, false);
  }
  /** A message that a person sends into the turn in progress. The coding agent runs its hook for it as well. */
  async steer(id: string): Promise<void> {
    const thread = this.#threads.get(id)!;
    await this.#hook("begin", thread, thread.agent, thread.model.model, this.conversation(id, thread.agent), "", 0);
  }

  /** Background work begins a turn. T3 Code shows its run a while after the hook of Claude Code, and before Antigravity's. */
  async wake(id: string, script: Script = {}, appears = 250): Promise<string> {
    const thread = this.#threads.get(id)!;
    const conv = this.conversation(id, thread.agent);
    const run = this.#newRun(thread, `wake-${randomUUID()}`, { isWake: true, status: "running", startedAt: Date.now(), conversation: conv });
    this.#scripts.set(run.id, script);
    const show = (): void => {
      thread.runs.push(Object.assign(run, { askedAt: Date.now() }));
      this.#show(id);
    };
    if (thread.agent === "antigravity") show();
    else setTimeout(show, appears);
    this.#track(this.#turn(thread, run));
    await until(() => thread.runs.includes(run));
    return run.id;
  }

  /** Waits until a run is over, and gives it. */
  async over(id: string, run: string, milliseconds = 15_000): Promise<StandInRun> {
    await until(() => (this.run(id, run)?.endedAt ?? null) !== null, milliseconds);
    return this.run(id, run);
  }
  /** Waits until everything that was begun is over. */
  async settle(): Promise<void> {
    while (this.#turns.size > 0) await Promise.all(this.#turns);
  }

  /** The runs that began, each with how it ended. A failure on a limit is "refused" with its message. */
  story(id: string): string[] {
    return this.runs(id).map(({ status, failure }) => (failure === undefined ? status : failure.class === "usage_limit" ? "refused" : failure.message));
  }

  #newRun(thread: Thread, message: string, rest: Partial<StandInRun> = {}): Mutable<StandInRun> {
    return { id: `run-${thread.id}-${randomUUID().slice(0, 8)}`, status: "queued", askedAt: Date.now(), startedAt: null, endedAt: null, model: thread.model, conversation: null, message, ...rest };
  }

  #add(thread: Thread, message: string, rest: Partial<StandInRun> = {}, script: Script = {}, isPersons = true): string {
    const run = this.#newRun(thread, message, rest);
    this.#scripts.set(run.id, script);
    const isBusy = thread.runs.some(({ status }) => status === "running" || status === "preparing");
    // What a person sends from T3 Code's own application lets the queue behind a failed run go on, and nothing else does.
    if (isPersons) for (const one of thread.runs) if (one.isHeld) one.isHeld = false;
    thread.runs.push(run);
    if (!isBusy && script.prepares !== undefined) {
      run.status = "preparing";
      this.#track(script.prepares.then(() => {
        if (run.status === "preparing") this.#start(thread, run);
      }));
    }
    if (isBusy || script.prepares !== undefined) this.#show(thread.id);
    else this.#start(thread, run);
    return run.id;
  }

  #start(thread: Thread, run: Mutable<StandInRun>): void {
    // Queued messages follow the thread's current provider/model when they begin (unless they carried an explicit model override).
    if (this.#scripts.get(run.id)?.model === undefined) run.model = thread.model;
    const runAgent = AGENT_BY_INSTANCE[run.model.instance] ?? thread.agent;
    const conv = this.conversation(thread.id, runAgent);
    Object.assign(run, { status: "running", startedAt: Date.now() });
    // A run that waited takes its place after those that began before it.
    thread.runs = [...thread.runs.filter((one) => one !== run), run];
    const isNew = !thread.runs.some(({ conversation }) => conversation === conv);
    const know = (): void => {
      run.conversation = conv;
      this.#show(thread.id);
    };
    if (isNew && runAgent === "codex" && this.learnsLate > 0) {
      this.#show(thread.id);
      setTimeout(know, this.learnsLate);
    } else know();
    this.#track(this.#turn(thread, run));
  }

  #track(turn: Promise<void>): void {
    const own = turn.finally(() => this.#turns.delete(own));
    this.#turns.add(own);
  }

  #end(thread: Thread, run: Mutable<StandInRun>, failure?: NonNullable<StandInRun["failure"]>): void {
    Object.assign(run, { status: failure === undefined ? "completed" : "failed", endedAt: Date.now(), ...(failure === undefined ? {} : { failure }) });
    // The queue waits behind a usage limit for as long as that run is the latest. An error of the provider holds it until somebody lets it go on.
    const waiting = thread.runs.filter(({ status }) => status === "queued");
    if (failure?.class === "provider_error") this.#holdQueue(thread, failure.message);
    const next = failure?.class === "usage_limit" ? undefined : waiting.find(({ isHeld }) => !isHeld);
    this.#show(thread.id);
    if (next !== undefined) this.#start(thread, next);
  }

  #holdQueue(thread: Thread, by: string): void {
    for (const one of thread.runs) if (one.status === "queued" && !one.isHeld) Object.assign(one, { isHeld: true, heldBy: by });
  }

  /** Takes what a client sends, once for each command ID. */
  #take(sent: Dispatched): string | null {
    this.dispatched.push(sent);
    const before = this.commands.get(sent.commandId);
    if (before !== undefined) return before;
    const thread = this.#threads.get(sent.threadId)!;
    const source = sent.manualContinuationOfRunId;
    const last = latestExecuted(thread.runs);
    if (sent.type === "queue.resume") {
      const refused = last?.failure?.class === "usage_limit" ? "Continue the limited thread before resuming its queue." : null;
      this.commands.set(sent.commandId, refused);
      if (refused === null) {
        for (const one of thread.runs) if (one.isHeld) one.isHeld = false;
        const next = thread.runs.find(({ status }) => status === "queued");
        this.#show(thread.id);
        if (next !== undefined && !thread.runs.some(({ status }) => status === "running")) this.#start(thread, next);
      }
      return refused;
    }
    const isRefused = source !== undefined && (last?.id !== source || last.failure?.class !== "usage_limit");
    const targetOverride = sent.modelSelection === undefined ? undefined : this.#box.providerOverrides.get(sent.modelSelection.instanceId);
    const isUnavailable = sent.modelSelection !== undefined && (targetOverride?.enabled === false || targetOverride?.installed === false || targetOverride?.availability === "unavailable");
    const answer = isUnavailable ? `Provider ${sent.modelSelection!.instanceId} is not available.` : isRefused ? "This thread can no longer be resumed from that run." : null;
    this.commands.set(sent.commandId, answer);
    if (answer === null) {
      if (sent.modelSelection !== undefined) {
        const nextAgent = AGENT_BY_INSTANCE[sent.modelSelection.instanceId];
        if (nextAgent !== undefined) thread.agent = nextAgent;
        thread.model = { instance: sent.modelSelection.instanceId, model: sent.modelSelection.model };
      }
      this.#add(thread, sent.messageId, source === undefined ? {} : { continues: source }, this.onDispatchedScript?.(sent) ?? {}, sent.creationSource === "web");
    }
    return answer;
  }

  #show(id: string): void {
    const { project = "shop", parent, model, runs, isArchived } = this.#threads.get(id)!;
    const conversations = [...new Map(runs.flatMap((run) => (run.conversation === null ? [] : [[`${run.model.instance}\n${run.conversation}`, { driver: run.model.instance, id: run.conversation }]]))).values()];
    this.#box.setThread({ id, project, title: id, runs: runs.map((run) => ({ ...run })), isArchived, model, conversations, ...(parent === undefined ? {} : { parent }) });
  }

  /** Runs the hook as the coding agent does, and gives what it printed. */
  async #hook(moment: Moment, { id }: Thread, agent: Agent, modelName: string, conversation: string, run: string, invocation: number): Promise<any> {
    if (this.asksElsewhere.get(agent) === null) return {};
    if (this.onBeforeHook !== undefined) await this.onBeforeHook(moment, id, run);
    this.hooks.push(`${moment} ${id}`);
    const input = agent === "antigravity" ? { conversationId: conversation, rootConversationId: conversation, invocationNum: invocation, modelName, lastUserInput: "do it" } : { session_id: conversation, hook_event_name: moment === "begin" ? "UserPromptSubmit" : "Stop", prompt: "do it", ...(agent === "codex" ? { model: modelName } : {}) };
    const environment: Record<string, string> = agent === "codex" ? {} : { T3CODE_THREAD_ID: id };
    const output = await (this.startsCommand ? this.#command(moment, agent, input, environment) : this.#call(moment, agent, input, environment));
    const answer = output.trim() === "" ? {} : JSON.parse(output);
    const note = answer.hookSpecificOutput?.additionalContext ?? answer.injectSteps?.[0]?.ephemeralMessage;
    if (note !== undefined) this.notes.set(run, note);
    if (this.onAfterHook !== undefined) await this.onAfterHook(moment, id, run);
    return answer;
  }

  async #command(moment: Moment, agent: Agent, input: object, environment: Record<string, string>): Promise<string> {
    const elsewhere = this.asksElsewhere.get(agent);
    const child = spawn(process.execPath, [HOOK, moment, agent], { env: { PATH: process.env["PATH"], HOME: this.#hookAt.home, ...(typeof elsewhere === "string" ? { BROAM_HOOK_BROAM_URL: elsewhere } : {}), ...environment }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(JSON.stringify(input));
    const [output, said] = await Promise.all([read(child.stdout), read(child.stderr)]);
    if (/did not answer in time/u.test(said)) this.isTooBusy = true;
    return output;
  }

  async #call(moment: Moment, agent: Agent, input: object, environment: Record<string, string>): Promise<string> {
    const started = performance.now();
    const waits = WAITS - this.startsFor;
    await sleep(this.startsFor);
    const question = questionOf(moment, agent, input as Record<string, unknown>, environment);
    if (question === null) return goesOn(agent);
    const transit = typeof this.hookTransit === "function" ? this.hookTransit() : this.hookTransit;
    const left = (): number => Math.max(0, WAITS - (performance.now() - started));
    let sent = false;
    const send = async (): Promise<string> => {
      if (transit > 0) await sleep(transit);
      const body = (async function* () {
        sent = true;
        yield Buffer.from(JSON.stringify({ ...question, "waits-for": Math.floor(waits) }));
      })();
      const answer = await fetch(`${this.asksElsewhere.get(agent) ?? this.#hookAt.broam}/v1/${moment === "begin" ? "turns" : "turn-ends"}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.#hookAt.token}` },
        body,
        duplex: "half",
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(waits, transit + 500)),
      } as RequestInit);
      if (answer.status !== 200) throw new Error(`status ${answer.status}`);
      const parsed: unknown = await answer.json();
      if (!isAnswer(moment, parsed)) throw new Error("unusable answer");
      return printed(moment, agent, parsed);
    };
    const pending = send();
    pending.catch(() => undefined);
    try {
      return await Promise.race([pending, sleep(Math.max(0, Math.ceil(left())), goesOn(agent), { ref: false })]);
    } catch {
      if (sent) {
        const remaining = left();
        if (remaining > 0) await sleep(Math.ceil(remaining), undefined, { ref: false });
      }
      return goesOn(agent);
    }
  }

  /** Sends one request in the conversation, for a run or for none. */
  async #ask(agent: Agent, conversation: string, run: StandInRun | null, takes: number, signal?: AbortSignal): Promise<Response> {
    const isClaude = agent === "claude-code";
    const headers: Record<string, string> = isClaude ? { "x-claude-code-session-id": conversation } : { "session-id": conversation, "thread-id": conversation };
    return fetch(`${this.#gateway}/${isClaude ? "claude/v1/messages" : "codex/v1/responses"}`, { method: "POST", headers: { authorization: `Bearer ${this.#key}`, "x-takes": String(takes), ...(run === null ? {} : { "x-run": run.id }), ...headers }, ...(signal === undefined ? {} : { signal }) });
  }

  async #turn(thread: Thread, run: Mutable<StandInRun>): Promise<void> {
    const { requests = [20], tool = 0, suggests = 0, compacts = false, fails = false, failsOnStart = false, ...script } = this.#scripts.get(run.id) ?? {};
    if (failsOnStart) return this.#end(thread, run, { class: "provider_error", message: PROVIDER_FAILED, resetsAt: null });
    const agent = AGENT_BY_INSTANCE[run.model.instance] ?? thread.agent;
    const conv = this.conversation(thread.id, agent);
    const isLimited = (): boolean => script.isLimited === true || this.limited.has(agent);
    if (agent === "antigravity") return this.#antigravity(thread, run, conv, requests, tool, isLimited);
    // Claude Code drops the request for a suggestion before it runs its hook.
    thread.suggestion?.abort();
    if (compacts) assert.equal((await this.#ask(agent, conv, run, 5)).status, 200);
    // Codex goes on with a run without running its hook, and Claude Code runs none for its own commands.
    if ((agent === "claude-code" && !run.text?.startsWith("/")) || (agent === "codex" && run.continues === undefined)) await this.#hook("begin", thread, agent, run.model.model, conv, run.id, 0);
    for (const [index, takes] of requests.entries()) {
      const answer = await this.#ask(agent, conv, run, takes);
      if (answer.status === 429) {
        const refusal = (await answer.json()) as { readonly error: Record<string, unknown> };
        if (agent === "claude-code") this.said.set(run.id, `API Error: Request rejected (429) · ${refusal.error["message"]}`);
        return this.#end(thread, run, reported(agent, refusal));
      }
      if (isLimited()) return this.#end(thread, run, { class: "usage_limit", message: PROVIDERS_OWN, resetsAt: Date.now() + 3_600_000 });
      run.hasWorked = true;
      if (script.usedTools === true || index < requests.length - 1) run.usedTools = true;
      this.#show(thread.id);
      if (fails) return this.#end(thread, run, { class: "provider_error", message: PROVIDER_FAILED, resetsAt: null });
      await (typeof tool === "number" ? sleep(tool) : tool);
    }
    const reply = script.reply ?? this.nextReply?.(thread.id, run, this.notes.get(run.id));
    if (reply !== undefined) {
      run.reply = reply;
      this.#show(thread.id);
    }
    if (script.beforeEnd !== undefined) await script.beforeEnd;
    const endAnswer = await this.#hook("end", thread, agent, run.model.model, conv, run.id, 0);
    if (endAnswer.decision === "block") {
      // Stop hook asked the agent to continue: one more request hits Xolotl's hold and ends the run in a usage-limit refusal.
      const follow = await this.#ask(agent, conv, run, 10);
      if (follow.status === 429) {
        const refusal = (await follow.json()) as { readonly error: Record<string, unknown> };
        if (agent === "claude-code") this.said.set(run.id, `API Error: Request rejected (429) · ${refusal.error["message"]}`);
        return this.#end(thread, run, reported(agent, refusal));
      }
    }
    if (suggests > 0) {
      thread.suggestion = new AbortController();
      void this.#ask(agent, conv, null, suggests, thread.suggestion.signal).catch(() => undefined);
      // The request is under way before T3 Code shows that the run is over.
      await sleep(20);
    }
    this.#end(thread, run);
  }

  async #antigravity(thread: Thread, run: Mutable<StandInRun>, conv: string, requests: readonly number[], tool: number | Promise<void>, isLimited: () => boolean): Promise<void> {
    const script = this.#scripts.get(run.id) ?? {};
    const continued = run.continues === undefined ? undefined : thread.runs.find(({ id }) => id === run.continues);
    // Antigravity cannot resume a run of its own without a message, but T3 Code hands over a refused run from another provider with a prompt.
    if (run.continues !== undefined && (continued === undefined || continued.model.instance === run.model.instance)) {
      return this.#end(thread, run, { class: "validation_error", message: "This provider cannot resume without a new message", resetsAt: null });
    }
    for (;;) {
      const answer = await this.#hook("begin", thread, "antigravity", run.model.model, conv, run.id, 0);
      if (answer.terminationBehavior !== "terminate") break;
      const said = answer.injectSteps[0].errorMessage.userMessage as string;
      const [, message, h, m, s] = /^Error 429, Message: (.+ Resets in (\d+)h(\d+)m(\d+)s), Status: RESOURCE_EXHAUSTED$/u.exec(said) ?? assert.fail(`T3 Code reads no limit in: ${said}`);
      if (!run.isWake) return this.#end(thread, run, { class: "usage_limit", message: message!, resetsAt: Date.now() + (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 });
      // Background work begins a turn again when a hook ends it.
      await sleep(100);
    }
    for (const [index, takes] of requests.entries()) {
      this.antigravity.push(run.id);
      await sleep(takes);
      if (isLimited()) return this.#end(thread, run, { class: "usage_limit", message: PROVIDERS_OWN, resetsAt: Date.now() + 3_600_000 });
      run.hasWorked = true;
      if (index === requests.length - 1) {
        const reply = script.reply ?? this.nextReply?.(thread.id, run, this.notes.get(run.id));
        if (reply !== undefined) run.reply = reply;
      }
      this.#show(thread.id);
      if (index === requests.length - 1 && script.beforeEnd !== undefined) await script.beforeEnd;
      const endAnswer = await this.#hook("end", thread, "antigravity", run.model.model, conv, run.id, index);
      if (endAnswer.terminationBehavior === "terminate") {
        const said = endAnswer.injectSteps[0].errorMessage.userMessage as string;
        const [, message, h, m, s] = /^Error 429, Message: (.+ Resets in (\d+)h(\d+)m(\d+)s), Status: RESOURCE_EXHAUSTED$/u.exec(said) ?? assert.fail(`T3 Code reads no limit in: ${said}`);
        return this.#end(thread, run, { class: "usage_limit", message: message!, resetsAt: Date.now() + (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 });
      }
      await (typeof tool === "number" ? sleep(tool) : tool);
    }
    this.#end(thread, run);
  }
}

/** How T3 Code reports a run that the gateway refused. */
function reported(agent: Agent, { error }: { readonly error: Record<string, unknown> }): NonNullable<StandInRun["failure"]> {
  if (agent === "claude-code") {
    const [, h, m, s] = /\(reset after (\d+)h (\d+)m (\d+)s\)/u.exec(String(error["message"]))!;
    return { class: "usage_limit", message: "Claude API rate limit reached. Try again later.", resetsAt: Date.now() + (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 };
  }
  // Codex hides the reason, and names the time in whole minutes.
  const at = Math.ceil(Number(error["resets_at"]) / 60) * 60_000;
  return { class: "usage_limit", message: `You've hit your usage limit. Try again at ${new Date(at).toISOString().slice(11, 16)}.`, resetsAt: at };
}
