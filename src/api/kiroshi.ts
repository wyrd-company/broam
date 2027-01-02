import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { z } from "zod";

import type { Refusal, SignedCall } from "../interface/v0-2/http-api.generated.ts";
import { below, isConnectionReset, retryLostRead, whyNoAnswer } from "../sources/reach.ts";

const SigningKey = z.object({ fingerprint: z.string(), publicKey: z.string() });
const Call = z.looseObject({
  connection: z.string(),
  sentAt: z.string(),
  caller: z.looseObject({ origin: z.string(), place: z.string(), pluginId: z.string(), user: z.looseObject({ issuer: z.string(), subject: z.string(), name: z.string().nullable() }) }),
  action: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

/** What the signed bytes begin with, so that a signature for something else is none for a call. */
const PURPOSE = Buffer.from("kiroshi-connection-call-v1\n");
const MINUTE = 60_000;

const refusal = (code: Refusal["code"], message: string): Refusal => ({ code, message });

/** Checks that a call comes from the one Kiroshi that Broam was told about, and that a person began it. */
export class Kiroshi {
  readonly url: string;
  readonly #now: () => number;
  #key: { readonly fingerprint: string; readonly key: KeyObject } | undefined;
  #askedAt = -Infinity;

  /** `now` gives milliseconds. */
  constructor(url: string, now: () => number = Date.now) {
    this.url = url;
    this.#now = now;
  }

  /** Asks Kiroshi for its key. Fails with what to tell a person. */
  async readKey(): Promise<void> {
    this.#askedAt = this.#now();
    const signal = AbortSignal.timeout(10_000);
    let status: number;
    let body: unknown;
    try {
      ({ status, body } = await retryLostRead(async () => {
        const answer = await fetch(below(this.url, "/api/v1/signing-key"), { headers: { "kiroshi-api-version": "1.4" }, redirect: "error", signal });
        const body: unknown = await answer.json().catch((error) => {
          if (isConnectionReset(error)) throw error;
          return null;
        });
        return { status: answer.status, body };
      }, signal));
    } catch (error) {
      throw new Error(whyNoAnswer(this.url, error), { cause: error });
    }
    const read = SigningKey.safeParse(body);
    if (status < 200 || status >= 300 || !read.success) throw new Error(`${this.url} gives no signing key (status ${status}). It has to be a Kiroshi Controller that signs its calls.`);
    this.#key = { fingerprint: read.data.fingerprint, key: createPublicKey({ key: Buffer.from(read.data.publicKey, "base64url"), format: "der", type: "spki" }) };
  }

  /** The call that was signed, or why it is refused. Nothing in the body is read before its signature is checked. */
  async check(fingerprint: string | undefined, signature: string | undefined, body: Buffer): Promise<SignedCall | Refusal> {
    const unknown = refusal("unknown-kiroshi", `Broam does not take changes from this Kiroshi. It expects the one at ${this.url}. If this is the right one, change kiroshi.url in Broam's file and restart it.`);
    if (!fingerprint || !signature) return unknown;
    // Anyone who reaches Broam can name a key that it does not have.
    if (this.#key?.fingerprint !== fingerprint && this.#now() - this.#askedAt >= MINUTE) await this.readKey().catch(() => undefined);
    if (this.#key === undefined) return refusal("cannot-check", `Broam cannot check who sent this, because ${this.url} does not give its key. Try again in a minute.`);
    if (this.#key.fingerprint !== fingerprint || !verify(null, Buffer.concat([PURPOSE, body]), this.#key.key, Buffer.from(signature, "base64url"))) return unknown;

    const read = Call.safeParse(parsed(body));
    if (!read.success) return refusal("invalid-call", "The call is not one that Broam can read.");
    const { connection, caller, sentAt } = read.data;
    if (connection !== "wyrd.broam.service" || caller.pluginId !== "wyrd.broam") return refusal("other-caller", "Broam takes calls from its own plugin alone.");
    if (caller.origin !== "person" || caller.place !== "controller") return refusal("not-a-person", "Only a person can do this, in Kiroshi.");
    if (!(Math.abs(this.#now() - Date.parse(sentAt)) <= MINUTE)) return refusal("wrong-time", "The call was signed more than a minute ago, or the clocks of Kiroshi and Broam differ.");
    return read.data as SignedCall;
  }
}

function parsed(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}
