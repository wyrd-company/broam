import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { getCACertificates } from "node:tls";
import { stringify } from "yaml";

import type { ServiceConfiguration } from "../interface/configuration.generated.ts";
import type { BudgetId, KynesAccepted, KynesAuthority, KynesReason, KynesRefusal, KynesRefused, KynesUnavailable } from "../interface/http-api.generated.ts";
import type { Log } from "../log.ts";
import type { Seconds } from "../pools/types.ts";

export type KynesConfig = NonNullable<ServiceConfiguration["kynes"]>;

/** Strict token syntax: `kynes.<operator>.<payload>` with no whitespace or extra dots. */
const TOKEN_PATTERN = /^kynes\.([a-z0-9][a-z0-9-]*)\.[A-Za-z0-9_=-]+$/u;
const KNOWN_REASONS: ReadonlySet<KynesReason> = new Set([
  "malformed",
  "unknown-operator",
  "bad-signature",
  "unsupported-version",
  "expired",
  "revoked",
  "broken-chain",
  "not-holder",
]);
/** Maximum number of verification calls waiting in the serialized queue before excess calls fail closed as `unavailable`. */
const MAX_QUEUE_DEPTH = 32;
const DEFAULT_TIMEOUT_MS = 5000;

export type KynesVerification =
  | {
      readonly outcome: "accepted";
      readonly check: KynesAccepted;
      readonly authority: KynesAuthority;
      readonly issuedAt: Seconds;
    }
  | {
      readonly outcome: "refused";
      readonly check: KynesRefused;
    }
  | {
      readonly outcome: "unavailable";
      readonly check: KynesUnavailable;
    };

export interface VerifyOptions {
  readonly token: string;
  readonly workspace: string;
  readonly thread: string;
  readonly budgetId: BudgetId;
  readonly budgetName: string;
  readonly closeAuthorityFrom: Seconds | null;
}

export interface KynesVerifierOptions {
  readonly config: KynesConfig | undefined;
  readonly stateDir: string;
  readonly caFile?: string;
  readonly program?: string;
  readonly maxQueueDepth?: number;
  readonly log?: Log;
}

interface ParsedVerifyOutput {
  readonly valid?: boolean;
  readonly reason?: unknown;
  readonly operator?: unknown;
  readonly label?: unknown;
  readonly issued?: unknown;
  readonly expires?: unknown;
  readonly subject?: unknown;
  readonly recipient?: unknown;
  readonly delegations?: unknown;
  readonly "holder-checked"?: unknown;
  readonly "revocation-checked"?: unknown;
  readonly grants?: unknown;
}

function parseTimeoutMs(timeout: string | undefined): number {
  if (timeout === undefined) return DEFAULT_TIMEOUT_MS;
  const match = /^(\d+)s$/u.exec(timeout);
  if (match === null) return DEFAULT_TIMEOUT_MS;
  return Math.max(1000, Math.min(10_000, Number(match[1]) * 1000));
}

function messageFor(result: KynesRefusal | "unavailable", budgetName: string, operator?: string): string {
  switch (result) {
    case "not-configured":
      return "This Broam has no Kynes settings configured, so the closure was proposed to an operator instead.";
    case "malformed":
      return "The token is not a valid Kynes token, so the closure was proposed to an operator instead.";
    case "unknown-operator":
      return "The token's operator key is not pinned in Broam's configuration, so the closure was proposed to an operator instead.";
    case "bad-signature":
      return "The token's signature could not be verified, so the closure was proposed to an operator instead.";
    case "unsupported-version":
      return "The token uses an unsupported version, so the closure was proposed to an operator instead.";
    case "expired":
      return "The token has expired, so the closure was proposed to an operator instead.";
    case "revoked":
      return "The token has been revoked, so the closure was proposed to an operator instead.";
    case "broken-chain":
      return "The token's delegation chain is broken, so the closure was proposed to an operator instead.";
    case "not-holder":
      return "This thread is not the token's recipient, so the closure was proposed to an operator instead.";
    case "not-held":
      return `The token does not hold close-epic for ${budgetName}, so the closure was proposed to an operator instead.`;
    case "issued-too-early":
      return `The token was issued before an operator last reopened or converted ${budgetName}, so it gives no authority any more.`;
    case "unavailable":
      return "Broam could not check the token, so nothing has changed. Ask again in some minutes, or without the token to propose the closure.";
  }
  void operator;
}

function resolveProgram(program: string): string {
  if (isAbsolute(program) || program.includes("/")) return program;
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!entry) continue;
    const candidate = join(entry, program);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return program;
}

/**
 * Verifies Kynes tokens for delegated epic closure by running the released `kynes verify` program.
 * Never logs, persists, or echoes raw tokens, substrings of them, or hashes of them.
 */
export class KynesVerifier {
  readonly #config: KynesConfig | undefined;
  readonly #program: string;
  readonly #timeoutMs: number;
  readonly #maxQueueDepth: number;
  readonly #log: Log | undefined;
  readonly #configPath: string | null;
  readonly #sslCertFile: string | undefined;
  #tail: Promise<void> = Promise.resolve();
  #queued = 0;

  constructor({ config, stateDir, caFile, program = "kynes", maxQueueDepth = MAX_QUEUE_DEPTH, log }: KynesVerifierOptions) {
    this.#config = config;
    this.#program = resolveProgram(program);
    this.#timeoutMs = parseTimeoutMs(config?.timeout);
    this.#maxQueueDepth = maxQueueDepth;
    this.#log = log;
    if (config === undefined) {
      this.#configPath = null;
      this.#sslCertFile = undefined;
      return;
    }
    const dir = join(stateDir, "kynes");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const clientConfig: Record<string, unknown> = {
      offline: config.revocation === "skip",
      "pinned-keys": config["pinned-keys"],
      ...(config["service-url"] === undefined ? {} : { "service-url": config["service-url"] }),
    };
    this.#configPath = join(dir, "client.yml");
    writeFileSync(this.#configPath, stringify(clientConfig), { mode: 0o600 });
    chmodSync(this.#configPath, 0o600);

    if (caFile !== undefined) {
      const bundlePath = join(dir, "ca-bundle.pem");
      const certs = [...new Set([...getCACertificates("system"), ...getCACertificates("default"), readFileSync(caFile, "utf8")])];
      writeFileSync(bundlePath, `${certs.join("\n")}\n`, { mode: 0o600 });
      chmodSync(bundlePath, 0o600);
      this.#sslCertFile = bundlePath;
    } else {
      this.#sslCertFile = process.env["SSL_CERT_FILE"];
    }
  }

  get isConfigured(): boolean {
    return this.#config !== undefined;
  }

  get skipsRevocation(): boolean {
    return this.#config?.revocation === "skip";
  }

  async verify({ token, workspace, thread, budgetId, budgetName, closeAuthorityFrom }: VerifyOptions): Promise<KynesVerification> {
    if (this.#config === undefined || this.#configPath === null) {
      return { outcome: "refused", check: { result: "not-configured", message: messageFor("not-configured", budgetName) } };
    }
    const match = TOKEN_PATTERN.exec(token);
    if (match === null) {
      return { outcome: "refused", check: { result: "malformed", message: messageFor("malformed", budgetName) } };
    }
    const handle = match[1]!;
    if (!Object.hasOwn(this.#config["pinned-keys"], handle)) {
      return { outcome: "refused", check: { result: "unknown-operator", message: messageFor("unknown-operator", budgetName) } };
    }
    if (this.#queued >= this.#maxQueueDepth) {
      this.#log?.bad("Kynes", `verify unavailable (queue full) workspace=${workspace} thread=${thread} budget=${budgetId}`);
      return { outcome: "unavailable", check: { result: "unavailable", message: messageFor("unavailable", budgetName) } };
    }

    const deadline = Date.now() + this.#timeoutMs;
    this.#queued += 1;
    const prev = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    try {
      await prev;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        this.#log?.bad("Kynes", `verify unavailable (timeout in queue) workspace=${workspace} thread=${thread} budget=${budgetId}`);
        return { outcome: "unavailable", check: { result: "unavailable", message: messageFor("unavailable", budgetName) } };
      }
      return await this.#runProgram({ token, handle, workspace, thread, budgetId, budgetName, closeAuthorityFrom, timeoutMs: remainingMs });
    } finally {
      this.#queued -= 1;
      release();
    }
  }

  async #runProgram({
    token,
    handle,
    workspace,
    thread,
    budgetId,
    budgetName,
    closeAuthorityFrom,
    timeoutMs,
  }: VerifyOptions & { readonly handle: string; readonly timeoutMs: number }): Promise<KynesVerification> {
    const grant = `close-epic=${budgetId}`;
    const expectedRecipient = `t3-thread:${thread}`;
    const args = ["verify", "--token-stdin", "--json", "--config", this.#configPath!, "--as", expectedRecipient, "--grant", grant];
    const env: NodeJS.ProcessEnv = this.#sslCertFile === undefined ? {} : { SSL_CERT_FILE: this.#sslCertFile };

    const { exitCode, stdout, timedOut, spawnError } = await new Promise<{
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly timedOut: boolean;
      readonly spawnError: boolean;
    }>((resolve) => {
      let settled = false;
      const done = (result: { readonly exitCode: number | null; readonly stdout: string; readonly timedOut: boolean; readonly spawnError: boolean }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      let child;
      try {
        child = spawn(this.#program, args, { env, stdio: ["pipe", "pipe", "ignore"] });
      } catch {
        return done({ exitCode: null, stdout: "", timedOut: false, spawnError: true });
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes <= 256 * 1024) chunks.push(chunk);
      });
      child.on("error", () => done({ exitCode: null, stdout: "", timedOut: false, spawnError: true }));
      child.on("close", (code, signal) => {
        done({ exitCode: signal === null ? code : null, stdout: Buffer.concat(chunks).toString("utf8"), timedOut: false, spawnError: false });
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done({ exitCode: null, stdout: "", timedOut: true, spawnError: false });
      }, timeoutMs);
      child.stdin.on("error", () => undefined);
      child.stdin.end(`${token}\n`);
    });

    const unavailable = (why: string): KynesVerification => {
      this.#log?.bad("Kynes", `verify exit=${exitCode ?? "none"} result=unavailable (${why}) workspace=${workspace} thread=${thread} budget=${budgetId}`);
      return { outcome: "unavailable", check: { result: "unavailable", message: messageFor("unavailable", budgetName) } };
    };

    if (spawnError) return unavailable("spawn-error");
    if (timedOut) return unavailable("timeout");

    let parsed: ParsedVerifyOutput | null = null;
    try {
      const raw = JSON.parse(stdout) as unknown;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) parsed = raw as ParsedVerifyOutput;
    } catch {
      parsed = null;
    }

    if (exitCode === 4) {
      this.#log?.plain("Kynes", `verify exit=4 result=not-held workspace=${workspace} thread=${thread} budget=${budgetId}`);
      return { outcome: "refused", check: { result: "not-held", message: messageFor("not-held", budgetName) } };
    }

    if (exitCode === 1) {
      const reason = typeof parsed?.reason === "string" && KNOWN_REASONS.has(parsed.reason as KynesReason) ? (parsed.reason as KynesReason) : null;
      if (reason === null) return unavailable("unknown-reason");
      this.#log?.plain("Kynes", `verify exit=1 result=${reason} workspace=${workspace} thread=${thread} budget=${budgetId}`);
      return { outcome: "refused", check: { result: reason, message: messageFor(reason, budgetName) } };
    }

    if (exitCode !== 0 || parsed === null) return unavailable("unexpected-exit");

    const revocationRequired = this.#config!.revocation !== "skip";
    const revocationChecked = parsed["revocation-checked"] === true;
    const grants = Array.isArray(parsed.grants) ? (parsed.grants as readonly Record<string, unknown>[]) : [];
    const grantHeld = grants.some((entry) => entry["name"] === "close-epic" && entry["value"] === budgetId && entry["held"] === true);
    const issued = typeof parsed.issued === "string" ? parsed.issued : null;
    const issuedMs = issued === null ? NaN : Date.parse(issued);
    const expires = parsed.expires === null ? null : typeof parsed.expires === "string" ? parsed.expires : undefined;
    const subject = typeof parsed.subject === "string" ? parsed.subject : null;
    const recipient = typeof parsed.recipient === "string" ? parsed.recipient : null;
    const label = parsed.label === null || parsed.label === undefined ? null : typeof parsed.label === "string" ? parsed.label : null;
    const rawDelegations = Array.isArray(parsed.delegations) ? (parsed.delegations as readonly Record<string, unknown>[]) : [];
    const delegations = rawDelegations.flatMap((entry) =>
      typeof entry["from"] === "string" && typeof entry["to"] === "string" ? [{ from: entry["from"], to: entry["to"] }] : [],
    );

    if (
      parsed.valid !== true ||
      parsed["holder-checked"] !== true ||
      recipient !== expectedRecipient ||
      !grantHeld ||
      parsed.operator !== handle ||
      (revocationRequired && !revocationChecked) ||
      !Number.isFinite(issuedMs) ||
      expires === undefined ||
      subject === null
    ) {
      return unavailable("invalid-accepted-payload");
    }

    const issuedAt = Math.floor(issuedMs / 1000);
    if (closeAuthorityFrom !== null && issuedAt <= closeAuthorityFrom) {
      this.#log?.plain("Kynes", `verify exit=0 result=issued-too-early workspace=${workspace} thread=${thread} budget=${budgetId}`);
      return { outcome: "refused", check: { result: "issued-too-early", message: messageFor("issued-too-early", budgetName) } };
    }

    this.#log?.plain("Kynes", `verify exit=0 result=accepted workspace=${workspace} thread=${thread} budget=${budgetId}`);
    return {
      outcome: "accepted",
      issuedAt,
      check: { result: "accepted", message: `The token of ${handle} holds close-epic for ${budgetName}.` },
      authority: {
        kind: "kynes",
        operator: handle,
        grant,
        label,
        issued: issued!,
        expires,
        subject,
        recipient,
        delegations,
        "revocation-checked": revocationChecked,
      },
    };
  }
}
