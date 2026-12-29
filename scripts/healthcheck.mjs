// Container healthcheck: resolves listen-address through the same configuration loader as
// `broam serve` (defaults -> /etc/broam/config.yml or BROAM_CONFIG -> BROAM_* environment
// variables) and exits 0 only when Broam answers "ok" on /healthz.
import { homedir } from "node:os";

import { loadService } from "../src/configuration/service.ts";

let listen;
try {
  listen = loadService({ arguments: [], environment: process.env, folder: process.cwd(), home: homedir() }).value["listen-address"];
} catch {
  process.exit(1);
}

const match = /^(.*):(\d+)$/u.exec(listen);
if (!match) process.exit(1);

const rawHost = match[1];
const port = match[2];
const host = rawHost === "0.0.0.0" || rawHost === "" ? "127.0.0.1" : rawHost === "[::]" || rawHost === "::" ? "[::1]" : rawHost;

try {
  const response = await fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(4000) });
  const body = (await response.text()).trim();
  process.exit(response.status === 200 && body === "ok" ? 0 : 1);
} catch {
  process.exit(1);
}
