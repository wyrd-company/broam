import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";

import { apiValidator } from "../interface/definitions.ts";
import type { ErrorAnswer, JoinRequest, PeopleActions, PeopleAnswer, Refusal, SignedCall, TurnAnswer, TurnRequest } from "../interface/http-api.generated.ts";
import { XolotlError } from "../sources/xolotl.ts";
import type { Workspaces } from "../workspaces/workspaces.ts";
import type { Kiroshi } from "./kiroshi.ts";

/** What an action does, once the call is checked. `address` is where the call came to. */
export type Actions = { readonly [Action in keyof PeopleActions]?: (payload: PeopleActions[Action]["payload"], call: SignedCall, address: string) => PeopleActions[Action]["result"] | Refusal };

export interface Parts {
  readonly workspaces: Workspaces;
  readonly kiroshi: Kiroshi;
  readonly actions: Actions;
  readonly failed: (error: unknown) => void;
}

type Status = 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503;
const failure = (context: Context, status: Status, code: ErrorAnswer["error"]["code"], message: string): Response => context.json({ error: { code, message } } satisfies ErrorAnswer, status);

const joinRequest = apiValidator<JoinRequest>("JoinRequest");
const turnRequest = apiValidator<TurnRequest>("TurnRequest");

/** What is wrong with a request first, by where it is in the body. */
const firstProblem = ({ issues: [issue] }: z.ZodError): string => `${issue!.path.join(".") || "The body"}: ${issue!.message}`;

/** The address by which the caller reached Broam, which a proxy in front of it names. */
function addressOf(context: Context): string {
  const first = (name: string): string | undefined => context.req.header(name)?.split(",")[0]?.trim() || undefined;
  return `${first("x-forwarded-proto") ?? "http"}://${first("x-forwarded-host") ?? first("host") ?? "localhost"}`;
}

/** Broam's HTTP API, as docs/specifications/http-api.openapi.yml defines it. */
export function api({ workspaces, kiroshi, actions, failed }: Parts): Hono {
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

  app.post("/v1/turns", async (context) => {
    const token = /^Bearer (\S+)$/iu.exec(context.req.header("authorization") ?? "")?.[1];
    if (token === undefined || (await workspaces.authenticate(token)) === null) return failure(context, 401, "unknown-token", "Broam does not know this token. Run broam-hook setup again.");
    const request = turnRequest.safeParse(await bodyOf(context));
    if (!request.success) return failure(context, 400, "invalid-request", firstProblem(request.error));
    // Nothing is blocked until a person has set a limit, and nobody can set one yet.
    return context.json({ action: "begin" } satisfies TurnAnswer);
  });

  // Kiroshi posts to the address that its owner entered, which has no path.
  for (const path of ["/", "/v1/people"]) {
    app.post(path, async (context) => {
      const body = Buffer.from(await context.req.arrayBuffer());
      const call = await kiroshi.check(context.req.header("kiroshi-signing-key"), context.req.header("kiroshi-signature"), body);
      return context.json(("code" in call ? { refused: call } : act(call, addressOf(context))) satisfies PeopleAnswer);
    });
  }

  function act(call: SignedCall, address: string): PeopleAnswer {
    const action = Object.hasOwn(actions, call.action) ? (actions[call.action as keyof Actions] as (payload: unknown, call: SignedCall, address: string) => Readonly<Record<string, unknown>> | Refusal) : undefined;
    if (action === undefined) return { refused: { code: "invalid-call", message: `This Broam has no action ${call.action}.` } };
    const answer = action(call.payload, call, address);
    return isRefusal(answer) ? { refused: answer } : { result: answer };
  }
  return app;
}

const isRefusal = (answer: object): answer is Refusal => "code" in answer && "message" in answer;

async function bodyOf(context: Context): Promise<unknown> {
  return context.req.json().catch(() => undefined);
}
