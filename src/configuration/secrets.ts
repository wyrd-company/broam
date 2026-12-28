import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request as overHttp } from "node:http";
import { request as overHttps } from "node:https";
import { promisify } from "node:util";

import type { OwnSecret, Secret, VaultSecret, VaultServer } from "../interface/configuration.generated.ts";

/** A secret cannot be had. `missing`: nobody has put it there. `silent`: what holds it does not answer, so it may work later. */
export class SecretError extends Error {
  readonly kind: "missing" | "silent";
  constructor(kind: "missing" | "silent", message: string) {
    super(message);
    this.kind = kind;
  }
}

/** Reads a secret from its source, anew each time. `folder` is where the setting was written, and a helper runs there. */
export async function readSecret(secret: Secret, vault: VaultServer | undefined, folder: string): Promise<string> {
  if ("vault" in secret) return readFromVault(secret.vault, vault, folder);
  if ("value" in secret) return secret.value;
  if ("file" in secret) {
    const text = await readFile(secret.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      throw new SecretError("missing", error.code === "ENOENT" ? `${secret.file} is not there.` : `${secret.file} cannot be read (${error.code}).`);
    });
    return filled(text, secret.file);
  }
  const [command, ...given] = secret.command as [string, ...string[]];
  try {
    const { stdout } = await promisify(execFile)(command, given, { cwd: folder, timeout: milliseconds(secret.timeout ?? "10s"), maxBuffer: 1024 * 1024 });
    return filled(stdout, `What ${command} printed`);
  } catch (error) {
    if (error instanceof SecretError) throw error;
    const { code, killed } = error as { code?: number | string; killed?: boolean };
    // Its output can hold the secret, so it is not shown.
    throw new SecretError("missing", killed ? `${command} took longer than ${secret.timeout ?? "10s"}.` : `${command} failed (${code}).`);
  }
}

function filled(text: string, where: string): string {
  const secret = text.trim();
  if (secret === "") throw new SecretError("missing", `${where} is empty.`);
  return secret;
}

const milliseconds = (duration: string): number => Number.parseInt(duration, 10) * (duration.endsWith("ms") ? 1 : 1000);

async function readFromVault({ mount = "secret", path, key }: VaultSecret["vault"], vault: VaultServer | undefined, folder: string): Promise<string> {
  if (vault === undefined) throw new SecretError("missing", "vault.address is not set, so nothing says which OpenBao server has it.");
  const token = await signIn(vault, folder);
  const place = `${mount}/${path}`;
  const { status, body } = await askVault(vault.address, "GET", `/v1/${encoded(mount)}/data/${encoded(path)}`, token);
  if (status === 404) throw new SecretError("missing", `OpenBao has nothing at ${place}.`);
  if (status !== 200) throw new SecretError("silent", `OpenBao does not give ${place} (status ${status}). Check the sign-in under vault.auth and its policy.`);
  const value = (body as { data?: { data?: Record<string, unknown> } }).data?.data?.[key];
  if (typeof value !== "string") throw new SecretError("missing", `OpenBao has no text under the key ${key} at ${place}.`);
  return filled(value, `The key ${key} at ${place}`);
}

const encoded = (path: string): string => path.split("/").filter(Boolean).map(encodeURIComponent).join("/");

async function signIn({ address, auth }: VaultServer, folder: string): Promise<string | undefined> {
  if (auth === undefined || auth.mode === "none") return undefined;
  const own = (secret: OwnSecret): Promise<string> => readSecret(secret, undefined, folder);
  if (auth.mode === "token") return own(auth.token);
  const { status, body } = await askVault(address, "POST", "/v1/auth/approle/login", undefined, { role_id: auth["role-id"], secret_id: await own(auth["secret-id"]) });
  const token = (body as { auth?: { client_token?: unknown } }).auth?.client_token;
  if (status !== 200 || typeof token !== "string") throw new SecretError("silent", `OpenBao does not accept the AppRole ${auth["role-id"]} (status ${status}).`);
  return token;
}

/** One request to OpenBao, over HTTP or over the socket that an address with `unix://` names. */
async function askVault(address: string, method: "GET" | "POST", path: string, token: string | undefined, given?: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
  const options = { method, headers: { "x-vault-request": "true", ...(token === undefined ? {} : { "x-vault-token": token }) }, signal: AbortSignal.timeout(10_000) };
  const base = address.replace(/\/+$/u, "");
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: unknown }>();
  const request = address.startsWith("unix://") ? overHttp({ ...options, socketPath: address.slice("unix://".length), path }) : (address.startsWith("https://") ? overHttps : overHttp)(`${base}${path}`, options);
  request.on("error", reject);
  request.on("response", (response) => {
    let text = "";
    response.setEncoding("utf8").on("data", (part: string) => (text += part)).on("error", reject).on("end", () => {
      try {
        resolve({ status: response.statusCode ?? 0, body: text === "" ? {} : JSON.parse(text) });
      } catch {
        resolve({ status: response.statusCode ?? 0, body: {} });
      }
    });
  });
  request.end(given === undefined ? undefined : JSON.stringify(given));
  return promise.catch(() => {
    throw new SecretError("silent", `OpenBao at ${address} does not answer.`);
  });
}
