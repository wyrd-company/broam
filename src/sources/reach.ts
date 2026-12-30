const UNTRUSTED = new Set(["SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_UNTRUSTED", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID"]);
const LOST_CONNECTION = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "ERR_SOCKET_CLOSED", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);

/** Why another system gave no answer. */
export function isUntrusted(error: unknown): boolean {
  for (let at: unknown = error; at instanceof Error; at = at.cause) if ("code" in at && UNTRUSTED.has(String(at.code))) return true;
  return false;
}

/** Whether a failure came from a reset or closed connection rather than a timeout, refusal or certificate error. */
export function isConnectionReset(error: unknown): boolean {
  if (isUntrusted(error)) return false;
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at.name === "AbortError" || at.name === "TimeoutError") return false;
    if ("code" in at && LOST_CONNECTION.has(String(at.code))) return true;
  }
  return false;
}

/** Runs a read once more immediately inside the same deadline when its connection was reset or closed. */
export async function retryLostRead<T>(read: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (signal?.aborted || !isConnectionReset(error)) throw error;
    return await read();
  }
}

/** What to tell a person when a system gave no answer. */
export const whyNoAnswer = (address: string, error: unknown): string =>
  isUntrusted(error) ? `${address} has a certificate that Broam does not trust. Set ca-file to the root certificate behind it.` : `${address} does not answer.`;

/** An address below another, which can have a path of its own. */
export const below = (address: string, path: string): URL => new URL(path.replace(/^\//u, ""), address.endsWith("/") ? address : `${address}/`);
