// Container healthcheck: exits 0 only when Broam answers "ok" on /healthz.
const listen = process.env["BROAM_LISTEN_ADDRESS"] ?? "127.0.0.1:8420";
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
