import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";

import { Refused } from "../budgets/budgets.ts";
import { CannotApply } from "../budgets/catalog.ts";
import type { CloseError } from "../budgets/closing.ts";
import { assertAgentAllowed, OperationNotAllowed } from "../change-sets/operations.ts";
import { apiValidator, payloadValidators } from "../interface/definitions.ts";
import type {
  After,
  Attribution,
  BudgetId,
  BudgetList,
  ChangeSetId,
  CloseAnswer,
  CloseRequest,
  Day,
  EpicFinished,
  EpicStanding,
  ErrorAnswer,
  EstimateRequest,
  FinishRequest,
  GateList,
  JoinRequest,
  LabelRequest,
  PathEstimateRequest,
  PeopleActions,
  PeopleAnswer,
  ProposalRequest,
  Proposed,
  Report,
  SignedCall,
  Slug,
  StartRequest,
  ThreadFilter,
  ThreadId,
  ThreadPage,
  TurnEndRequest,
  TurnRequest,
  WorkspaceId,
} from "../interface/http-api.generated.ts";
import { XolotlError } from "../sources/xolotl.ts";
import type { Starts } from "../starts/starts.ts";
import type { Turns } from "../turns/turns.ts";
import type { Workspaces } from "../workspaces/workspaces.ts";
import type { Kiroshi } from "./kiroshi.ts";

/** What an action does, once the call and its payload are checked. */
export type Actions = {
  readonly [Action in keyof PeopleActions]?: (
    payload: PeopleActions[Action]["payload"],
    call: SignedCall,
    address: string,
  ) => PeopleActions[Action]["result"] | Promise<PeopleActions[Action]["result"]>;
};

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
  readonly budgets: (workspace: WorkspaceId, thread: ThreadId | null) => Promise<BudgetList | null>;
  readonly threads: (filter: ThreadFilter, limit: number, after?: After) => Promise<ThreadPage>;
  readonly report: (from?: Day, to?: Day, after?: After) => Promise<Report>;
  readonly label: (workspace: WorkspaceId, thread: ThreadId, request: LabelRequest) => Promise<Attribution | CloseError>;
  readonly estimate: (workspace: WorkspaceId, budget: BudgetId, request: EstimateRequest) => Promise<EpicStanding | CloseError>;
  readonly estimateByPath: (workspace: WorkspaceId, owner: string, request: PathEstimateRequest) => Promise<CloseError | null>;
  readonly closeEpic: (workspace: WorkspaceId, budget: BudgetId, request: CloseRequest) => Promise<CloseAnswer | CloseError>;
  readonly finishByPath: (workspace: WorkspaceId, owner: string, request: FinishRequest) => Promise<EpicFinished | CloseError>;
  readonly proposeChangeSet: (workspace: WorkspaceId, request: ProposalRequest) => Promise<Proposed | CloseError>;
  readonly withdrawChangeSet: (workspace: WorkspaceId, changeSetId: ChangeSetId, thread: ThreadId) => Promise<CloseError | null>;
  readonly failed: (error: unknown) => void;
}

type Status = 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503;
const failure = (context: Context, status: Status, code: ErrorAnswer["error"]["code"], message: string, extra?: Pick<ErrorAnswer["error"], "problems">): Response =>
  context.json({ error: { code, message, ...(extra === undefined ? {} : extra) } } satisfies ErrorAnswer, status);

const joinRequest = apiValidator<JoinRequest>("JoinRequest");
const turnRequest = apiValidator<TurnRequest>("TurnRequest");
const turnEndRequest = apiValidator<TurnEndRequest>("TurnEndRequest");
const startRequest = apiValidator<StartRequest>("StartRequest");
const labelRequest = apiValidator<LabelRequest>("LabelRequest");
const estimateRequest = apiValidator<EstimateRequest>("EstimateRequest");
const pathEstimateRequest = apiValidator<PathEstimateRequest>("PathEstimateRequest");
const closeRequest = apiValidator<CloseRequest>("CloseRequest");
const finishRequest = apiValidator<FinishRequest>("FinishRequest");
const proposalRequest = apiValidator<ProposalRequest>("ProposalRequest");
const slug = apiValidator<Slug>("Slug");
const payloads = payloadValidators();

/** Old 0.1/0.2 actions that return `page-outdated` when called by an older Kiroshi plugin. */
const OUTDATED_ACTIONS = new Set([
  "overview",
  "shares.preview",
  "shares.save",
  "budget.preview",
  "budget.add",
  "budget.edit",
  "budget.remove",
  "epic.finish",
  "epic.dismiss",
  "lending.save",
  "limit.end",
  "ready.add",
  "ready.order",
  "ready.remove",
  "reset.expect",
  "promotion.save",
  "label.preview",
  "thread.label",
  "thread.move",
]);

/** What is wrong with a request first, by where it is in the body. Never repeats secret values. */
const firstProblem = ({ issues: [issue] }: z.ZodError): string => {
  const path = issue!.path.join(".") || "The body";
  if (path === "kynes-token") return "kynes-token: invalid or longer than 65536 characters";
  return `${path}: ${issue!.message}`;
};

function addressOf(context: Context): string {
  const first = (name: string): string | undefined => context.req.header(name)?.split(",")[0]?.trim() || undefined;
  return `${first("x-forwarded-proto") ?? "http"}://${first("x-forwarded-host") ?? first("host") ?? "localhost"}`;
}

/** Broam 0.3.0 HTTP API, as `docs/specifications/http-api.openapi.yml` defines it. */
export function api(parts: Parts): Hono {
  const { workspaces, kiroshi, turns, starts, actions, act: perform, gates, budgets, threads, report, label, estimate, estimateByPath, closeEpic, finishByPath, proposeChangeSet, withdrawChangeSet, failed } = parts;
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
    const answer = await budgets(workspace, thread ?? null);
    return answer === null ? failure(context, 404, "unknown-thread", "Broam does not know this thread yet. Ask again in a minute.") : context.json(answer);
  });

  app.get("/v1/threads", async (context) => {
    if ((await workspaceOf(context)) === null) return unknownToken(context);
    const q = (name: string): string | undefined => {
      const v = context.req.query(name);
      return v === undefined || v === "" ? undefined : v;
    };
    const rawLimit = q("limit");
    let limit = 50;
    if (rawLimit !== undefined) {
      if (!/^\d+$/u.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200) {
        return failure(context, 400, "invalid-request", "limit: Must be an integer from 1 to 200.");
      }
      limit = Number(rawLimit);
    }
    const rawHeld = q("held");
    let held: boolean | undefined;
    if (rawHeld !== undefined) {
      if (rawHeld !== "true" && rawHeld !== "false") return failure(context, 400, "invalid-request", "held: Must be true or false.");
      held = rawHeld === "true";
    }
    const filter: ThreadFilter = {
      ...(q("workspace") !== undefined ? { workspace: q("workspace")! } : {}),
      ...(q("budget") !== undefined ? { budget: q("budget")! } : {}),
      ...(held !== undefined ? { held } : {}),
      ...(q("thread-group") !== undefined ? { "thread-group": q("thread-group")! } : {}),
      ...(q("project") !== undefined ? { project: q("project")! } : {}),
      ...(q("repo") !== undefined ? { repo: q("repo")! } : {}),
      ...(q("from") !== undefined ? { from: q("from")! } : {}),
      ...(q("to") !== undefined ? { to: q("to")! } : {}),
    };
    return context.json(await threads(filter, limit, q("after")));
  });

  app.put("/v1/threads/:thread/label", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const request = labelRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const answer = await label(workspace, context.req.param("thread"), request.data);
    return "status" in answer ? failure(context, answer.status, answer.error.code, answer.error.message) : context.json(answer);
  });

  app.put("/v1/budgets/:budget/estimate", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const request = estimateRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const answer = await estimate(workspace, context.req.param("budget"), request.data);
    return "status" in answer ? failure(context, answer.status, answer.error.code, answer.error.message) : context.json(answer);
  });

  app.post("/v1/budgets/:budget/close", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const raw = await bodyOf(context);
    if (typeof raw === "object" && raw !== null && "kynes-token" in raw && typeof (raw as Record<string, unknown>)["kynes-token"] === "string" && ((raw as Record<string, unknown>)["kynes-token"] as string).length > 65536) {
      return failure(context, 400, "invalid-request", "kynes-token: longer than 65536 characters");
    }
    const request = closeRequest.safeParse(raw);
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const answer = await closeEpic(workspace, context.req.param("budget"), request.data);
    return "status" in answer ? failure(context, answer.status, answer.error.code, answer.error.message) : context.json(answer);
  });

  app.post("/v1/change-sets", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const raw = await bodyOf(context);
    // Check agent allow-list BEFORE strict schema validation so forbidden ops/fields get 403 `operation-not-allowed`, not 400.
    if (typeof raw === "object" && raw !== null && Array.isArray((raw as Record<string, unknown>)["operations"])) {
      const ops = (raw as { operations: unknown[] }).operations;
      const validShape = ops.every((o) => typeof o === "object" && o !== null && typeof (o as Record<string, unknown>)["op"] === "string");
      if (validShape) {
        try {
          assertAgentAllowed(ops as never);
        } catch (err) {
          if (err instanceof OperationNotAllowed) return failure(context, 403, err.code, err.message);
        }
      }
    }
    const request = proposalRequest.safeParse(raw);
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    try {
      const answer = await proposeChangeSet(workspace, request.data);
      return "status" in answer ? failure(context, answer.status, answer.error.code, answer.error.message, answer.error.problems ? { problems: answer.error.problems } : undefined) : context.json(answer);
    } catch (err) {
      if (err instanceof OperationNotAllowed) return failure(context, 403, err.code, err.message);
      if (err instanceof CannotApply) return failure(context, 422, "cannot-apply", err.message, { problems: err.problems.map((text) => ({ operation: null, text })) });
      if (err instanceof Refused) {
        const status: Status = err.refusal.code === "not-your-change-set" ? 403 : err.refusal.code === "change-set-decided" ? 409 : 404;
        return failure(context, status, err.refusal.code === "not-found" ? "unknown-change-set" : err.refusal.code, err.refusal.message);
      }
      throw err;
    }
  });

  app.delete("/v1/change-sets/:changeSet", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const thread = context.req.query("thread");
    if (!thread) return failure(context, 400, "invalid-request", "thread: Name the thread that made this change set.");
    const refused = await withdrawChangeSet(workspace, context.req.param("changeSet"), thread);
    return refused === null ? context.body(null, 204) : failure(context, refused.status, refused.error.code, refused.error.message);
  });

  app.get("/v1/report", async (context) => {
    if ((await workspaceOf(context)) === null) return unknownToken(context);
    const from = context.req.query("from") || undefined;
    const to = context.req.query("to") || undefined;
    const after = context.req.query("after") || undefined;
    if (from !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(from)) return failure(context, 400, "invalid-request", "from: Must be YYYY-MM-DD.");
    if (to !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(to)) return failure(context, 400, "invalid-request", "to: Must be YYYY-MM-DD.");
    return context.json(await report(from, to, after));
  });

  // Legacy 0.2 compatibility routes
  app.put("/v1/owners/:product/:epic/estimate", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const owner = [context.req.param("product"), context.req.param("epic")];
    if (!owner.every((part) => slug.safeParse(part).success)) return failure(context, 400, "invalid-request", "The path has to name a product and an epic, such as storefront/checkout-epic.");
    const request = pathEstimateRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const problem = await estimateByPath(workspace, owner.join("/"), request.data);
    return problem === null ? context.body(null, 204) : failure(context, problem.status, problem.error.code, problem.error.message);
  });

  app.post("/v1/owners/:product/:epic/finish", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const owner = [context.req.param("product"), context.req.param("epic")];
    if (!owner.every((part) => slug.safeParse(part).success)) return failure(context, 400, "invalid-request", "The path has to name a product and an epic, such as storefront/checkout-epic.");
    const request = finishRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    const answer = await finishByPath(workspace, owner.join("/"), request.data);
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
      const isMissingForThread = (given["delegated"] === true || given["wake"] === true) && given["for-thread"] === undefined;
      const isForNobody = given["delegated"] !== true && ["owner", "launch-id", "thread", "project"].every((name) => given[name] === undefined);
      return failure(context, 400, "invalid-request", isMissingForThread ? "for-thread: A delegated or waking start must name the thread it is for." : isForNobody ? "owner: Name the owner, or the thread or the project that says it." : firstProblem(request.error));
    }
    const answer = await starts.request(workspace, request.data);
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
    const answer = await starts.read(workspace, context.req.param("start"), wait, context.req.raw.signal);
    return "error" in answer ? context.json({ error: answer.error } satisfies ErrorAnswer, answer.status) : context.json(answer);
  });

  app.delete("/v1/starts/:start", async (context) => {
    const workspace = await workspaceOf(context);
    if (workspace === null) return unknownToken(context);
    const refused = starts.withdraw(workspace, context.req.param("start"));
    return refused === null ? context.body(null, 204) : context.json({ error: refused.error } satisfies ErrorAnswer, refused.status);
  });

  // Kiroshi signed-call routes (`/` and `/v1/people`)
  for (const path of ["/", "/v1/people"]) {
    app.post(path, async (context) => {
      const body = Buffer.from(await context.req.arrayBuffer());
      const call = await kiroshi.check(context.req.header("kiroshi-signing-key"), context.req.header("kiroshi-signature"), body);
      return context.json(("code" in call ? { refused: call } : await act(call, addressOf(context))) satisfies PeopleAnswer);
    });
  }

  // `/v1/people/:action` — supports Kiroshi signed calls now; direct OIDC web UI sessions land in Task 11.
  app.post("/v1/people/:action", async (context) => {
    if (context.req.header("kiroshi-signature") !== undefined) {
      const body = Buffer.from(await context.req.arrayBuffer());
      const call = await kiroshi.check(context.req.header("kiroshi-signing-key"), context.req.header("kiroshi-signature"), body);
      if ("code" in call) return context.json({ refused: call } satisfies PeopleAnswer);
      if (call.action !== context.req.param("action")) {
        return context.json({ refused: { code: "invalid-call", message: `The signed call action ${call.action} does not match the path.` } } satisfies PeopleAnswer);
      }
      return context.json(await act(call, addressOf(context)));
    }
    return failure(context, 401, "not-signed-in", "Sign in to Broam's web interface first.");
  });

  async function act(call: SignedCall, address: string): Promise<PeopleAnswer> {
    if (OUTDATED_ACTIONS.has(call.action)) {
      return { refused: { code: "page-outdated", message: "Update the Broam plugin in Kiroshi. This page is of an earlier version." } };
    }
    if (!actions.has(call.action)) return { refused: { code: "invalid-call", message: `This Broam has no action ${call.action}.` } };
    const validator = payloads.get(call.action);
    if (validator === undefined) return { refused: { code: "invalid-call", message: `This Broam has no action ${call.action}.` } };
    const payload = validator.safeParse(call.payload);
    if (!payload.success) return { refused: { code: "invalid-call", message: firstProblem(payload.error) } };
    return perform(call.action, payload.data, call, address);
  }

  return app;
}

async function bodyOf(context: Context): Promise<unknown> {
  return context.req.json().catch(() => undefined);
}
