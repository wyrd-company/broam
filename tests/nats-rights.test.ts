import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, suite, test } from "node:test";

import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

import { NatsSink, STREAM, SUBJECTS, type StreamEvent } from "../src/sources/nats.ts";

const IMAGE = "nats:2.12-alpine@sha256:b270f5e2428354c0335612694d7dd2fb588148e567a5757fdff325ef9c9332e6";
const PAGE = readFileSync(new URL("../docs/user/configuration.md", import.meta.url), "utf8");

interface Right {
  readonly may: "publish" | "subscribe";
  readonly subject: string;
  /** Whether only a Broam that has to create the stream needs it. */
  readonly toCreate: boolean;
}

/** The rights as the configuration page gives them to its reader. */
const RIGHTS: Right[] = [...PAGE.matchAll(/^\| (Publish|Subscribe) \| `([^`]+)` \| (.+) \|$/gmu)].map(([, may, subject, why]) => ({ may: may!.toLowerCase() as Right["may"], subject: subject!, toCreate: why!.includes("Not needed when you make the stream yourself") }));
const TO_CREATE = RIGHTS;
const WITH_A_STREAM = RIGHTS.filter(({ toCreate }) => !toCreate);

const EVENT: StreamEvent = { id: "event-1", type: "broam.gate.removed", at: "2026-09-14T09:30:00Z", budget: "storefront", pool: "claude/7d" };

const servers: string[] = [];
const docker = (...given: string[]): string => execFileSync("docker", given, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A real NATS server where whoever connects without a name has these rights and no others. */
async function server(rights: readonly Right[]): Promise<{ url: string; admin: JetStreamManager; end: () => Promise<void> }> {
  const only = (may: Right["may"]) => {
    const subjects = rights.filter((right) => right.may === may).map(({ subject }) => subject);
    // An empty list of what is allowed allows everything.
    return subjects.length > 0 ? `{ allow: ${JSON.stringify(subjects)} }` : '{ deny: ">" }';
  };
  const settings = `
    jetstream { store_dir: /tmp/jetstream }
    authorization { users: [
      { user: admin, password: admin }
      { user: broam, password: broam, permissions: { publish: ${only("publish")}, subscribe: ${only("subscribe")} } }
    ] }
    no_auth_user: broam`;
  const id = docker("run", "--detach", "--rm", "--publish", "127.0.0.1::4222", "--env", `SETTINGS=${settings}`, "--entrypoint", "sh", IMAGE, "-c", 'printf %s "$SETTINGS" > /tmp/nats.conf && exec nats-server -c /tmp/nats.conf');
  servers.push(id);
  const url = `nats://${docker("port", id, "4222/tcp").split("\n")[0]}`;
  for (const end = Date.now() + 20_000; ; ) {
    try {
      const connection = await connect({ servers: url, user: "admin", pass: "admin", timeout: 1000, reconnect: false });
      return { url, admin: await jetstreamManager(connection), end: () => connection.close() };
    } catch (error) {
      if (Date.now() > end) throw new Error(`NATS did not start: ${docker("logs", id)}`, { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** What becomes of an event that Broam publishes with these rights. */
async function published(rights: readonly Right[], made?: { max_age: number }): Promise<{ stored: unknown; maxAge: number | bigint }> {
  const nats = await server(rights);
  const sink = new NatsSink({ url: nats.url, timeoutMs: 1000 });
  try {
    if (made !== undefined) await nats.admin.streams.add({ name: STREAM, subjects: [...SUBJECTS], ...made });
    const signal = AbortSignal.timeout(10_000);
    await sink.ready(signal);
    await sink.publish(EVENT, signal);
    const message = await nats.admin.streams.getMessage(STREAM, { last_by_subj: EVENT.type });
    return { stored: message?.json(), maxAge: (await nats.admin.streams.info(STREAM)).config.max_age };
  } finally {
    await sink.close();
    await nats.end();
  }
}

const hasDocker = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;

// CI has Docker, so there a missing one fails the tests. The Dev Container has none.
suite("the NATS rights that the configuration page names", { skip: !hasDocker && process.env["CI"] === undefined && "needs Docker for a real NATS server" }, () => {
  after(() => {
    if (servers.length > 0) docker("rm", "--force", ...servers);
  });

  test("the page names them", () => {
    assert.ok(WITH_A_STREAM.length > 0 && TO_CREATE.length > WITH_A_STREAM.length, JSON.stringify(RIGHTS));
  });

  test("are enough for Broam to create its stream and publish", async () => {
    assert.deepEqual(await published(TO_CREATE), { stored: EVENT, maxAge: 0 });
  });

  test("are enough for a stream made beforehand, whose limits stay", async () => {
    const week = 7 * 24 * 3600 * 1e9;
    assert.deepEqual(await published(WITH_A_STREAM, { max_age: week }), { stored: EVENT, maxAge: week });
  });

  for (const right of TO_CREATE) {
    test(`are the least: without ${right.may} ${right.subject} no event arrives`, async () => {
      const others = (rights: readonly Right[]) => rights.filter((one) => one !== right);
      await assert.rejects(right.toCreate ? published(others(TO_CREATE)) : published(others(WITH_A_STREAM), { max_age: 0 }), /permission|timeout|timed out|no responders/iu);
    });
  }
});
