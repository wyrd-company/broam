import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";

import { apiValidator, payloadValidators } from "../interface/v0-2/definitions.ts";
import type { BudgetList, Epic, EpicFinished, ErrorAnswer, EstimateRequest, FinishRequest, GateList, JoinRequest, Label, LabelRequest, Owner, PeopleActions, PeopleAnswer, SignedCall, Slug, StartAnswer, StartRequest, ThreadId, TurnEndRequest, TurnRequest } from "../interface/v0-2/http-api.generated.ts";
import { XolotlError } from "../sources/xolotl.ts";
import type { Answered, EndedStart, Starts } from "../starts/starts.ts";
import type { StartRefusal } from "../starts/types.ts";
import type { Turns } from "../turns/turns.ts";
import type { ReportRefused } from "./finishing.ts";
import type { Workspaces } from "../workspaces/workspaces.ts";
import type { Kiroshi } from "./kiroshi.ts";

/** What an action does, once the call and its payload are checked. `address` is where the call came to. It throws `Refused` when nothing can be read or changed. */
export type Actions = { readonly [Action in keyof PeopleActions]?: (payload: PeopleActions[Action]["payload"], call: SignedCall, address: string) => PeopleActions[Action]["result"] };

export interface Parts {
  readonly workspaces: Workspaces;
  readonly kiroshi: Kiroshi;
  readonly turns: Pick<Turns, "begin" | "end"> & Partial<Pick<Turns, "clock" | "nowMonotonic">>;
  readonly starts: Pick<Starts, "request" | "read" | "withdraw">;
  /** The actions that this version of Broam has. */
  readonly actions: ReadonlySet<string>;
  /** Does one of them for a person, once the call and its payload are checked. */
  readonly act: (action: string, payload: unknown, call: SignedCall, address: string) => Promise<PeopleAnswer>;
  readonly gates: () => GateList;
  /** What every budget has left, and what a thread of a workspace is for when one is named, or `null` for a thread that Broam does not know. */
  readonly budgets: (workspace: string, thread: ThreadId | null) => BudgetList | null;
  /** An epic by its path, or `null` for one that Broam knows nothing of. */
  readonly epic: (epic: string) => Epic | null;
  /** Changes what a thread of a workspace says it is for, and gives what it is for then. */
  readonly label: (workspace: string, thread: string, parts: LabelRequest) => Promise<Label>;
  /** Keeps what an epic takes, or says what is wrong with it. */
  readonly estimate: (workspace: string, owner: Owner, request: EstimateRequest) => Promise<Pick<ErrorAnswer["error"], "code" | "message"> | null>;
  /** Finishes an epic for the agent that runs it, or says why not. */
  readonly finish: (workspace: string, epic: Owner, request: FinishRequest) => Promise<EpicFinished | ReportRefused>;
  readonly failed: (error: unknown) => void;
}

type Status = 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503;
const failure = (context: Context, status: Status, code: ErrorAnswer["error"]["code"], message: string): Response => context.json({ error: { code, message } } satisfies ErrorAnswer, status);

const joinRequest = apiValidator<JoinRequest>("JoinRequest");
const turnRequest = apiValidator<TurnRequest>("TurnRequest");
const turnEndRequest = apiValidator<TurnEndRequest>("TurnEndRequest");
const startRequest = apiValidator<StartRequest>("StartRequest");
const labelRequest = apiValidator<LabelRequest>("LabelRequest");
const finishRequest = apiValidator<FinishRequest>("FinishRequest");
const estimateRequest = apiValidator<EstimateRequest>("EstimateRequest");
const slug = apiValidator<Slug>("Slug");
const payloads = payloadValidators();

/** What is wrong with a request first, by where it is in the body. */
const firstProblem = ({ issues: [issue] }: z.ZodError): string => `${issue!.path.join(".") || "The body"}: ${issue!.message}`;

/** The address by which the caller reached Broam, which a proxy in front of it names. */
function addressOf(context: Context): string {
  const first = (name: string): string | undefined => context.req.header(name)?.split(",")[0]?.trim() || undefined;
  return `${first("x-forwarded-proto") ?? "http"}://${first("x-forwarded-host") ?? first("host") ?? "localhost"}`;
}

/** Broam's HTTP API, as src/interface/v0-2/http-api.openapi.yml defines it. */
/** What became of a start, as 0.2 says it. It knows none whose thread is woken: one that the update took over waits, and one that has ended is not there. */
function asOf02(answer: Answered | StartRefusal): StartAnswer | StartRefusal {
  if (!("status" in answer)) return answer;
  if (answer.status === "queued") {
    const { "queued-at": _, ...rest } = answer;
    return { ...rest, status: "waiting" };
  }
  if (answer.status === "expired" || answer.status === "cancelled") return { status: 404, error: { code: "unknown-start", message: `${(answer as EndedStart).text}. Ask for it again.` } };
  return answer as StartAnswer | StartRefusal;
}

export function api({ workspaces, kiroshi, turns, starts, actions, act: perform, gates, budgets, epic, label, estimate, finish, failed }: Parts): Hono {
  const app = new Hono();
  app.use(bodyLimit({ maxSize: 1024 * 1024, onError: (context) => failure(context, 400, "invalid-request", "The body is larger than 1 MiB.") }));
  app.onError((error, context) => {
    failed(error);
    return failure(context, 500, "failed", "Broam failed. Its log says why.");
  });
  app.notFound((context) => failure(context, 404, "not-found", "Broam has nothing at this address."));
  app.get("/healthz", (context) => context.text("ok"));

  app.post("/v1/workspaces", async (context) => {
    const request = joinRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    try {
      const answer = await workspaces.join(request.data);
      return "error" in answer ? context.json({ error: answer.error } satisfies ErrorAnswer, answer.status) : context.json(answer);
    } catch (error) {
      if (!(error instanceof XolotlError)) throw error;
      failed(error);
      return failure(context, 503, "xolotl-unreachable", "Broam cannot reach Xolotl to ask whose key this is. Run the command again when it can.");
    }
  });

  /** The workspace whose token a request carries, or `null`. */
  const workspaceOf = async (context: Context): Promise<string | null> => {
    const token = /^Bearer (\S+)$/iu.exec(context.req.header("authorization") ?? "")?.[1];
    return token === undefined ? null : workspaces.authenticate(token);
  };
  const unknownToken = (context: Context): Response => failure(context, 401, "unknown-token", "Broam does not know this token. Run broam-hook setup again.");

  app.get("/v1/gates", async (context) => ((await workspaceOf(context)) === null ? unknownToken(context) : context.json(gates())));

  app.get("/v1/budgets", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const thread = context.req.query("thread");
    if (thread === "") return failure(context, 400, "invalid-request", "thread: Name a thread, or leave it out.");
    const answer = budgets(workspace, thread ?? null);
    return answer === null ? failure(context, 404, "unknown-thread", "Broam does not know this thread yet. Ask again in a minute.") : context.json(answer);
  });

  app.get("/v1/owners/:product/:epic", async (context) => {
    if ((await workspaceOf(context)) === null) return unknownToken(context);
    const parts = [context.req.param("product"), context.req.param("epic")];
    if (!parts.every((part) => slug.safeParse(part).success)) return failure(context, 400, "invalid-request", "The path has to be that of an epic with its product, such as storefront/checkout-epic.");
    const path = parts.join("/");
    const answer = epic(path);
    return answer === null ? failure(context, 404, "unknown-epic", `Broam knows no epic ${path}. Check the name.`) : context.json(answer);
  });

  app.put("/v1/threads/:thread/label", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const request = labelRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    return context.json(await label(workspace, context.req.param("thread"), request.data));
  });

  app.put("/v1/owners/:product/:epic/estimate", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const owner = [context.req.param("product"), context.req.param("epic")];
    if (!owner.every((part) => slug.safeParse(part).success)) return failure(context, 400, "invalid-request", "The path has to name a product and an epic, such as storefront/checkout-epic.");
    const request = estimateRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const problem = await estimate(workspace, owner.join("/"), request.data);
    return problem === null ? context.body(null, 204) : failure(context, problem.code === "epic-finished" ? 409 : 422, problem.code, problem.message);
  });

  app.post("/v1/owners/:product/:epic/finish", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const owner = [context.req.param("product"), context.req.param("epic")];
    if (!owner.every((part) => slug.safeParse(part).success)) return failure(context, 400, "invalid-request", "The path has to name a product and an epic, such as storefront/checkout-epic.");
    const request = finishRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const answer = await finish(workspace, owner.join("/"), request.data);
    return "status" in answer ? failure(context, answer.status, answer.error.code, answer.error.message) : context.json(answer);
  });

  app.post("/v1/turns", async (context) => {
    const arrived = turns.clock?.() ?? { mono: turns.nowMonotonic?.() ?? performance.now(), wall: Date.now() };
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const request = turnRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    return context.json(await turns.begin(workspace, request.data, arrived));
  });

  app.post("/v1/turn-ends", async (context) => {
    const arrived = turns.clock?.() ?? { mono: turns.nowMonotonic?.() ?? performance.now(), wall: Date.now() };
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const request = turnEndRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    return context.json(await turns.end(workspace, request.data, arrived));
  });

  app.post("/v1/starts", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const body = await bodyOf(context);
    const request = startRequest.safeParse(body);
    if (!request.success) {
      const given = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const isMissingForThread = given["delegated"] === true && given["for-thread"] === undefined;
      const isForNobody = given["delegated"] !== true && ["owner", "launch-id", "thread", "project"].every((name) => given[name] === undefined);
      return failure(context, 400, "invalid-request", isMissingForThread ? "for-thread: A delegated start must name the thread it is for." : isForNobody ? "owner: Name the owner, or the thread or the project that says it." : firstProblem(request.error));
    }
    const answer = asOf02(await starts.request(workspace, request.data));
    return "error" in answer ? context.json({ error: answer.error } satisfies ErrorAnswer, answer.status) : context.json(answer);
  });

  app.get("/v1/starts/:start", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const rawWait = context.req.query("wait");
    let wait = 0;
    if (rawWait !== undefined) {
      if (!/^\d+$/u.test(rawWait) || Number(rawWait) > 60) {
        return failure(context, 400, "invalid-request", "wait: Must be a whole number of seconds from 0 to 60.");
      }
      wait = Number(rawWait);
    }
    const answer = asOf02(await starts.read(workspace, context.req.param("start"), wait, context.req.raw.signal));
    return "error" in answer ? context.json({ error: answer.error } satisfies ErrorAnswer, answer.status) : context.json(answer);
  });

  app.delete("/v1/starts/:start", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const refused = starts.withdraw(workspace, context.req.param("start"));
    return refused === null ? context.body(null, 204) : context.json({ error: refused.error } satisfies ErrorAnswer, refused.status);
  });

  // Kiroshi posts to the address that its owner entered, which has no path.
  for (const path of ["/", "/v1/people"]) {
    app.post(path, async (context) => {
      const body = Buffer.from(await context.req.arrayBuffer());
      const call = await kiroshi.check(context.req.header("kiroshi-signing-key"), context.req.header("kiroshi-signature"), body);
      return context.json(("code" in call ? { refused: call } : await act(call, addressOf(context))) satisfies PeopleAnswer);
    });
  }

  async function act(call: SignedCall, address: string): Promise<PeopleAnswer> {
    // The plugin of Broam 0.1 shows these words on its page.
    if (call.action === "overview") return { refused: { code: "page-outdated", message: "Update the Broam plugin in Kiroshi. This page is of an earlier version." } };
    if (!actions.has(call.action)) return { refused: { code: "invalid-call", message: `This Broam has no action ${call.action}.` } };
    const payload = payloads.get(call.action)!.safeParse(call.payload);
    if (!payload.success) return { refused: { code: "invalid-call", message: firstProblem(payload.error) } };
    return perform(call.action, payload.data, call, address);
  }
  return app;
}

async function bodyOf(context: Context): Promise<unknown> {
  return context.req.json().catch(() => undefined);
}
