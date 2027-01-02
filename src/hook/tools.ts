import { randomUUID } from "node:crypto";

import definition from "../interface/v0-2/agent-tools.schema.v1.json" with { type: "json" };
import type { ToolInputs } from "../interface/v0-2/agent-tools.generated.ts";
import type { BudgetList, BudgetRef, BudgetRoom, Epic, EpicFinished, ErrorAnswer, EstimateRequest, FinishRequest, Label, ModelChoice, PoolRef, StartAnswer, StartRequest, Time } from "../interface/v0-2/http-api.generated.ts";
import { validator, type JsonSchema } from "../interface/definitions.ts";

/** What Broam said to a question. */
export type Answered<Body> = { readonly status: 200; readonly body: Body } | { readonly status: 204 } | { readonly status: 0; readonly body: ErrorAnswer };
const SILENCE = "Broam does not answer";
/** There is no answer of Broam's. Its message says why, for an agent. */
export class NoAnswer extends Error {
  constructor(why = SILENCE) {
    super(why);
  }
}

/** Who calls a tool, and how it asks Broam. */
export interface Caller {
  /** The thread that T3 Code started the command for, or `null` outside of one. */
  readonly thread: string | null;
  /** Asks Broam, and once more when it does not answer. It throws `NoAnswer` when there is none then. */
  readonly ask: <Body>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => Promise<Answered<Body>>;
  /** Has Broam put something in the place of what was there, once. A repeat could come after something newer. */
  readonly tell: <Body>(path: string, body: unknown) => Promise<Answered<Body>>;
  /** Asks Broam once for something that it may take up to `seconds` over. */
  readonly poll: <Body>(path: string, seconds: number) => Promise<Answered<Body>>;
  /** The time in seconds. */
  readonly now: () => number;
  /** Lets some seconds pass, and fails when the call is cancelled. */
  readonly pause: (seconds: number) => Promise<void>;
}

/** What an agent reads. */
export interface Said {
  readonly text: string;
  readonly isError: boolean;
}
const say = (text: string): Said => ({ text, isError: false });
const fail = (text: string): Said => ({ text, isError: true });

type Name = keyof ToolInputs;
type Tools = { readonly [Tool in Name]: (input: ToolInputs[Tool], caller: Caller) => Promise<Said> };

/** How long `wait_for_start` waits, for how long one question of it does, and how long after a failure it asks again, in seconds. */
const WAIT = 120;
const STEP = 50;
const PAUSE = 5;
/** For how long after Broam's last answer a silent Broam keeps work waiting that had to wait then, in seconds. */
const SILENT = 600;

const refused = ({ body }: { readonly body: ErrorAnswer }): Said => fail(body.error.message);
const isEpic = (owner: string | null | undefined): owner is string => owner?.includes("/") ?? false;
const pathOf = (thread: string): string => encodeURIComponent(thread);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A time as an agent reads it, such as `Wed 10 Mar 09:00 UTC`. */
function when(time: Time): string {
  const at = new Date(time);
  return `${DAYS[at.getUTCDay()]} ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.toISOString().slice(11, 16)} UTC`;
}
/** A time as an agent gives it back, in whole seconds. */
const stamp = (seconds: number): Time => new Date(Math.floor(seconds) * 1000).toISOString().replace(".000Z", "Z");
const opens = ({ at, about }: { readonly at: Time; readonly about: boolean }): string => `Opens ${about ? "about " : ""}${when(at)}.`;
const sentences = (reasons: readonly { readonly text: string }[]): string => reasons.map(({ text }) => `${text}.`).join(" ");

const NOT_READ = "What is left is not known, because its week has not been read yet.";
/** What a line calls a pool. A Broam from before this hook gives one name alone. */
const calledOf = (pool: Omit<PoolRef, "full-name"> & Partial<PoolRef>): string => pool["full-name"] ?? pool.name;

/** How a budget stands with one provider. */
function room({ pool, state, reasons, reopens, left, borrows, used, share, "resets-at": resetsAt }: BudgetRoom): string {
  if (state === "closed") return `${calledOf(pool)}: closed. ${sentences(reasons)}${reopens === null ? "" : ` ${opens(reopens)}`}`;
  const open = state === "narrowed" ? "open for one piece of automated work at a time" : "open";
  const what =
    left === null ? `. ${NOT_READ}`
    : borrows ? `, ${left}% of the week left to borrow for a new start. It has used ${used}% and its share is ${share}%.`
    : `, ${left}% of the week left for a new start. It has used ${used}% of its ${share}%.`;
  return `${calledOf(pool)}: ${open}${what}${resetsAt === null ? "" : ` Resets ${when(resetsAt)}.`}`;
}

/** How a budget stands with every provider. A Broam from before this hook does not name those that were never read. */
const roomsOf = (rooms: readonly BudgetRoom[], { "unread-providers": unread = [] }: Partial<BudgetList>): string[] => [...rooms.map(room), ...unread.map(({ provider }) => `${provider.name}: open. ${NOT_READ}`)];

/** Whether an epic is finished, in a sentence that begins with what it is called. */
function endOf({ finished, estimate }: Epic, called: string): string {
  if (finished !== null) return `${called} is finished. ${finished.by === "agent" ? "An agent" : "A person"} said so on ${when(finished.at)}.`;
  return estimate?.tasks == null ? `${called} is not finished.` : `${called} is not finished: ${estimate["finished-tasks"]} of ${estimate.tasks} tasks are.`;
}

/** What work counts for, in a sentence about a thread, where "Unassigned" means nothing. */
const counted = ({ id, name }: BudgetRef): string => (id === "unassigned" ? "as work without a budget" : `for ${name}`);

/** The same of what an epic's threads use after its end. Where its share is nobody's, a budget can cover their types of work. */
const countedAfter = (into: BudgetRef, now = ""): string => `${counted(into)}${now}${into.id === "unassigned" ? ", or in the budget for its type where there is one" : ""}`;

const begin = (request: string, { "provider-instance": instance, model }: ModelChoice): string => `call delegate_task with clientRequestId ${request}, provider instance ${instance} and model ${model}`;
const ASKS_ITSELF = "The new thread asks Broam itself before its first turn.";
/** What a start's state asks of the agent. */
function started(body: StartAnswer, waits: string, again: string, at: number): Said {
  const { start } = body;
  if (body.status === "admitted") {
    const thread = body["thread-id"];
    if (thread !== undefined) return say(`This work has begun already, in thread ${thread}. Do not delegate it again.`);
    const room = body["is-unread"] === true ? "Whether there is room is not known, because the week of this provider has not been read yet. Begin within ten minutes." : "Room is kept for it for ten minutes.";
    return say(`Begin now: ${begin(body["request-id"], body.model)}. ${room} If you do not begin it, call withdraw_start with ${start}.`);
  }
  return say(`${waits}. ${sentences(body.reasons)} ${body.reopens !== null ? opens(body.reopens) : body.reasons.every(({ kind }) => kind === "narrowed") ? "It has no known time: the place is free as soon as the run that holds it has ended." : "It has no known time."}\nTo go on waiting, call wait_for_start${again} with start ${start} and last_answer ${stamp(at)} within ten minutes. To give up, or to name other models, call withdraw_start with ${start}. Other models need a new request_id.`);
}

const listed = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);
/** Who else of an epic works or waits. */
function others(epic: string, running: number, waiting: number): string {
  const [run, wait] = [running === 1 ? "is still running" : "are still running", waiting === 1 ? "waits" : "wait"];
  const threads = (count: number): string => `${count} other ${count === 1 ? "thread" : "threads"} of ${epic}`;
  return running === 0 ? `${threads(waiting)} ${wait}.` : `${threads(running)} ${run}${waiting === 0 ? "" : ` and ${waiting} ${wait}`}.`;
}

const isPath = (epic: string): boolean => epic.split("/").length === 2;
const ownerPath = (epic: string): string => `/v1/owners/${epic.split("/").map(encodeURIComponent).join("/")}`;
const NO_PATH = "Name the epic with its project, such as storefront/checkout-epic.";
const NO_BUDGETS = "No budget is set in Broam yet, so nothing waits.";
const askEpic = (epic: string, { ask }: Caller): Promise<Answered<Epic>> => ask("GET", ownerPath(epic));
const askBudgets = ({ thread, ask }: Caller): Promise<Answered<BudgetList>> => ask("GET", thread === null ? "/v1/budgets" : `/v1/budgets?thread=${pathOf(thread)}`);

async function showEpic(epic: string, caller: Caller): Promise<Said> {
  if (!isPath(epic)) return fail(NO_PATH);
  const [found, budgets] = [await askEpic(epic, caller), await caller.ask<BudgetList>("GET", "/v1/budgets")];
  if (found.status !== 200) return found.status === 0 ? refused(found) : fail(NO_BUDGETS);
  if (budgets.status !== 200) return budgets.status === 0 ? refused(budgets) : fail(NO_BUDGETS);
  const { name, finished, "counts-in": countsIn } = found.body;
  const where = finished !== null ? ` Its work counts ${countedAfter(countsIn, " now")}.` : countsIn.id === epic ? "" : ` It has no budget of its own, so its work counts ${countedAfter(countsIn)}.`;
  const rooms = budgets.body.budgets.find(({ id }) => id === countsIn.id)?.pools ?? [];
  return say([`${endOf(found.body, `${name} (${epic})`)}${where}`, ...(budgets.body["limits-set"] ? roomsOf(rooms, budgets.body) : [NO_BUDGETS])].join("\n"));
}

/** What Broam said, or `null` when nobody knows whether it did what it was told. */
const confirmed = <Body>(telling: Promise<Answered<Body>>): Promise<Answered<Body> | null> =>
  telling.catch((error: unknown) => {
    if (!(error instanceof NoAnswer) || error.message !== SILENCE) throw error;
    return null;
  });
const UNCONFIRMED = say("Broam did not confirm this, so it may be kept or not. Nothing waits for it. Send it again in a minute, with what is true then.");

const TOOLS: Tools = {
  async show_budget({ epic, all = false }, caller) {
    if (epic !== undefined) return showEpic(epic, caller);
    if (!all && caller.thread === null) return fail("This session is not a thread of T3 Code, so it has no budget of its own. Name an epic, or ask for all.");
    const answer = all ? await caller.ask<BudgetList>("GET", "/v1/budgets") : await askBudgets(caller);
    if (answer.status !== 200) return answer.status === 0 ? refused(answer) : fail(NO_BUDGETS);
    const { "limits-set": areLimitsSet, budgets, thread } = answer.body;
    if (!areLimitsSet) return say(NO_BUDGETS);
    if (all) return say(budgets.map(({ id, name, pools }) => [id === "unassigned" ? name : `${name} (${id})`, ...roomsOf(pools, answer.body)].join("\n")).join("\n\n"));

    const { budget, label } = thread!;
    const owner = label.owner.value === "unassigned" ? null : label.owner.value;
    const type = label["work-type"].value === null ? "" : `, as ${label["work-type"].value}`;
    const head =
      owner === null ? `This thread works for no project or epic, so it counts ${counted(budget)}${type}.`
      : label.owner.from === "work-type" ? `This thread counts for ${budget.name} (${owner}), the budget for its type of work.`
      : owner === budget.id ? `This thread counts for ${budget.name} (${owner})${type}.`
      : `This thread works for ${owner}, which has no budget of its own and counts ${counted(budget)}${type}.`;
    const found = isEpic(owner) ? await askEpic(owner, caller) : null;
    return say([head, ...roomsOf(budgets.find(({ id }) => id === budget.id)!.pools, answer.body), ...(found?.status === 200 ? [endOf(found.body, found.body.name)] : [])].join("\n"));
  },

  async request_start({ request_id: id, work_type: type, models, owner }, caller) {
    const { thread, ask } = caller;
    if (thread === null) return fail("This session is not a thread of T3 Code, so it cannot hand work to another one.");
    const choices = models.map(({ provider_instance: instance, model }): ModelChoice => ({ "provider-instance": instance, model }));
    try {
      const request: StartRequest = { "request-id": id, ...(owner === undefined ? {} : { owner }), "work-type": type, models: choices, "for-thread": thread, delegated: true };
      const answer = await ask<StartAnswer>("POST", "/v1/starts", request);
      return answer.status === 200 ? started(answer.body, `This work has to wait, as ${answer.body.start}`, "", caller.now()) : answer.status === 0 ? refused(answer) : fail("Broam gave no start.");
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error;
      return say(`${error.message}. If it told you before that this work has to wait, call wait_for_start with the start and the last_answer from then. If not, begin the work: ${begin(id, choices[0]!)}, the first that you named. ${ASKS_ITSELF}`);
    }
  },

  async wait_for_start({ start, last_answer: given }, { thread, poll, now, pause }) {
    if (thread === null) return fail("This session is not a thread of T3 Code, so no start of its waits.");
    const until = now() + WAIT;
    for (let last = Date.parse(given) / 1000; ; ) {
      try {
        const seconds = Math.min(STEP, Math.max(0, Math.ceil(until - now())));
        const answer = await poll<StartAnswer>(`/v1/starts/${encodeURIComponent(start)}?wait=${seconds}`, seconds);
        if (answer.status !== 200) return answer.status === 0 ? refused(answer) : fail("Broam gave no start.");
        last = now();
        if (answer.body.status === "admitted" || last >= until) return started(answer.body, "This work still has to wait", " again", last);
      } catch (error) {
        if (!(error instanceof NoAnswer)) throw error;
        if (now() + PAUSE < until) {
          await pause(PAUSE);
          continue;
        }
        // The agent brings the time back, so it counts also in another command and after a restart.
        if (now() - last >= SILENT) return say(`${error.message}, and its last answer is more than ten minutes old. Begin the work anyway: call delegate_task with your request_id as clientRequestId and with the first model that you named. ${ASKS_ITSELF}`);
        return say(`${error.message}, and it had said that this work has to wait. So it still waits. Ask again in a minute, with start ${start} and last_answer ${stamp(last)}.`);
      }
    }
  },

  async withdraw_start({ start }, { thread, ask }) {
    if (thread === null) return fail("This session is not a thread of T3 Code, so it has no start to give up.");
    try {
      const answer = await ask("DELETE", `/v1/starts/${encodeURIComponent(start)}`);
      // That is also what a withdrawal finds whose first answer was lost.
      if (answer.status === 0 && answer.body.error.code === "unknown-start") return say("No place is held for it.");
      return answer.status === 0 ? refused(answer) : say("Withdrawn. Nothing is kept for it any more.");
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error;
      return say(`${error.message}. What it kept for this start is free again after ten minutes by itself.`);
    }
  },

  async label_thread({ owner, work_type: type }, { thread, tell }) {
    if (thread === null) return fail("This session is not a thread of T3 Code, so there is nothing to label.");
    if (owner === undefined && type === undefined) return fail("Give owner, work_type or both.");
    const answer = await confirmed(tell<Label>(`/v1/threads/${pathOf(thread)}/label`, { ...(owner === undefined ? {} : { owner }), ...(type === undefined ? {} : { "work-type": type }) }));
    if (answer === null) return UNCONFIRMED;
    if (answer.status !== 200) return answer.status === 0 ? refused(answer) : fail("Broam kept no label.");
    const { owner: { value: of }, "work-type": { value: as } } = answer.body;
    return say(`This thread counts for ${of === null || of === "unassigned" ? "no project or epic" : of}${as === null ? "" : `, as ${as}`}: from now on, and for all that it used this week where nothing had said it before.`);
  },

  async send_estimate({ epic, name, tasks, finished_tasks: finished, work }, { tell }) {
    if (!isPath(epic)) return fail(NO_PATH);
    const request: EstimateRequest = {
      ...(name === undefined ? {} : { name }),
      ...(tasks === undefined ? {} : { tasks }),
      ...(finished === undefined ? {} : { "finished-tasks": finished }),
      work: work.map(({ provider, model, work_type: type, usd, finished_usd: done }) => ({ provider, ...(model === undefined ? {} : { model }), "work-type": type, usd, ...(done === undefined ? {} : { "finished-usd": done }) })),
    };
    const answer = await confirmed(tell(`${ownerPath(epic)}/estimate`, request));
    if (answer === null) return UNCONFIRMED;
    return answer.status === 0 ? refused(answer) : say("Kept. The Budgets page compares it with the epic's budget. Send all of it again as tasks finish.");
  },

  async finish_epic({ epic }, { thread, ask }) {
    if (!isPath(epic)) return fail(NO_PATH);
    if (thread === null) return fail("This session is not a thread of T3 Code, so Broam cannot tell who reports this.");
    let answer: Answered<EpicFinished>;
    try {
      // Each call is a report of its own, and one whose answer is lost is sent again as the same.
      answer = await ask<EpicFinished>("POST", `${ownerPath(epic)}/finish`, { "report-id": `tool-${randomUUID()}`, thread } satisfies FinishRequest);
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error;
      return say(`${error.message}, so the epic may not be finished there yet. Nothing waits for it: try again before you end your work.`);
    }
    if (answer.status !== 200) return answer.status === 0 ? refused(answer) : fail("Broam finished nothing.");
    const { name, finished, already, "put-back-at": putBack, returned, "counts-in": into, running, waiting } = answer.body;
    // The answer was lost, and a person was quicker than the same report sent again.
    if (putBack !== null) return say(`${name} was finished, and a person has put it back on ${when(putBack)}. It is open again until a person finishes it. Do not report it again.`);
    if (already) return say(`${name} was finished already, by ${finished.by === "agent" ? "an agent" : "a person"} on ${when(finished.at)}. Nothing has changed.`);
    const seen = "and people see that on the Budgets page.";
    const share = returned === null ? null : [`${returned.share}%`, ...(returned.exceptions.length === 0 ? [] : [`and ${listed(returned.exceptions.map(({ pool, share: there }) => `${there}% on ${calledOf(pool)}`))},`])].join(", ");
    const goOn = running + waiting === 0 ? `This thread goes on, and counts ${countedAfter(into)}.` : `${others(name, running, waiting)} They and this thread go on, and count ${countedAfter(into, " now")}.`;
    return say(`${share === null ? `${name} is finished, ${seen}` : `${name} is finished. Its share of ${share} is back in ${into.name}, ${seen}`} ${goOn}`);
  },
};

interface Defined extends JsonSchema {
  readonly title: string;
  readonly "x-annotations": Readonly<Record<string, boolean>>;
}
const defined = Object.entries(definition.$defs as unknown as Readonly<Record<Name, Defined>>) as [Name, Defined][];
/** The part of a tool's definition that says what it takes. */
const inputOf = ({ title: _title, description: _description, ...rest }: Defined): JsonSchema => Object.fromEntries(Object.entries(rest).filter(([key]) => !key.startsWith("x-"))) as JsonSchema;

/** What the command says of itself, for an agent. */
export const INSTRUCTIONS = definition.description;
/** The tools as an agent's program lists them. */
export const LIST = defined.map(([name, tool]) => ({ name, title: tool.title, description: tool.description!, inputSchema: inputOf(tool), annotations: tool["x-annotations"] }));

const inputs = new Map(defined.map(([name, tool]) => [name as string, validator<ToolInputs[Name]>({ $schema: "https://json-schema.org/draft/2020-12/schema", ...inputOf(tool) })]));

/** Does what an agent asks of a tool, or gives `null` when there is no such tool. */
export async function call(name: string, given: unknown, caller: Caller): Promise<Said | null> {
  const tool = Object.hasOwn(TOOLS, name) ? (TOOLS[name as Name] as (input: unknown, caller: Caller) => Promise<Said>) : undefined;
  if (tool === undefined) return null;
  const input = inputs.get(name)!.safeParse(given ?? {});
  if (!input.success) {
    const [problem] = input.error.issues;
    return fail(`${problem!.path.join(".") || "The input"}: ${problem!.message}`);
  }
  try {
    return await tool(input.data, caller);
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    return say(`${error.message}. Nothing waits for this: go on with your work, and try again later.`);
  }
}
