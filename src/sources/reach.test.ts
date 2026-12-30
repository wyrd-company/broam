import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { isConnectionReset, retryLostRead } from "./reach.ts";

const coded = (code: string, message = code): Error => Object.assign(new Error(message), { code });

suite("retryLostRead", () => {
  test("retries once on a lost connection, stops after two, and skips aborted signals or other errors", async () => {
    // Recovers after one nested ECONNRESET.
    let attempts = 0;
    assert.equal(
      await retryLostRead(async () => {
        if (++attempts === 1) throw new TypeError("fetch failed", { cause: coded("ECONNRESET") });
        return "ok";
      }),
      "ok",
    );
    assert.equal(attempts, 2);

    // Stops after two lost connections in a row.
    attempts = 0;
    await assert.rejects(
      retryLostRead(async () => {
        attempts++;
        throw new TypeError("fetch failed", { cause: coded("UND_ERR_SOCKET") });
      }),
      (error: unknown) => isConnectionReset(error),
    );
    assert.equal(attempts, 2);

    // Never retries when the deadline signal is aborted, or for refusal / certificate / plain errors.
    for (const [label, error, signal] of [
      ["aborted", new TypeError("fetch failed", { cause: coded("ECONNRESET") }), AbortSignal.abort()],
      ["refused", new TypeError("fetch failed", { cause: coded("ECONNREFUSED") }), undefined],
      ["untrusted", new TypeError("fetch failed", { cause: coded("SELF_SIGNED_CERT_IN_CHAIN") }), undefined],
      ["plain", new Error("status 502"), undefined],
    ] as const) {
      let seen = 0;
      await assert.rejects(
        retryLostRead(async () => {
          seen++;
          throw error;
        }, signal),
      );
      assert.equal(seen, 1, label);
    }
  });
});
