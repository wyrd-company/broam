import type { Loaded } from "../configuration/configuration.ts";
import { ConfigurationError } from "../configuration/configuration.ts";
import { readSecret, SecretError } from "../configuration/secrets.ts";
import type { HookConfiguration } from "../interface/configuration.generated.ts";

/** A request to Broam that came to nothing, in words of our own. */
export class RequestError extends Error {}

/** Reads the workspace's token, anew each time, so that one that `setup` has replaced is the one that is used. */
export async function tokenOf({ value: { token: from, vault }, originOf }: Loaded<HookConfiguration>): Promise<string> {
  const { name, folder } = originOf(["token"]);
  const token = await readSecret(from, vault, folder);
  // Node.js names the value when it refuses it as a header, so such a one never gets there.
  if (!/^[\x21-\x7e]+$/u.test(token)) throw new SecretError("missing", `${name}, token: this is not a token of Broam's, because it has a space, a line break or a letter that none has. Run broam-hook setup again.`);
  return token;
}

/** Sends something with the token. What a connection says of its failure can hold what was sent, so only its code is told. */
export async function send(address: string, token: string, { headers = {}, ...init }: Omit<RequestInit, "headers"> & { readonly headers?: Record<string, string>; readonly duplex?: "half" }): Promise<Response> {
  try {
    return await fetch(address, { ...init, headers: { ...headers, authorization: `Bearer ${token}` }, redirect: "error" });
  } catch (error) {
    throw new RequestError(`${redactAddress(address)} does not answer (${codeOf(error)}).`);
  }
}

/** Reads an answer as JSON. */
export const read = (answer: Response): Promise<unknown> =>
  answer.json().catch(() => {
    throw new RequestError("The answer is not JSON, so it is not Broam's.");
  });

export const redactAddress = (raw: string): string => {
  try {
    const { origin, pathname } = new URL(raw);
    return `${origin}${pathname}`;
  } catch {
    return "[invalid address]";
  }
};

/** What a failure is called, without what it says. */
function codeOf(error: unknown): string {
  const { name, code, cause } = (error ?? {}) as { readonly name?: unknown; readonly code?: unknown; readonly cause?: unknown };
  const inside = cause === undefined ? null : codeOf(cause);
  return inside ?? ([code, name].find((one): one is string => typeof one === "string" && /^\w{1,60}$/u.test(one)) ?? "unknown");
}

/** Why something failed: what we say of it, or for any other error only what that is called. */
export const whyOf = (error: unknown): string => (error instanceof RequestError || error instanceof ConfigurationError || error instanceof SecretError ? error.message : `It failed (${codeOf(error)}).`);
