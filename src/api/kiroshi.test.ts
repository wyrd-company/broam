import assert from "node:assert/strict";
import { after, before, suite, test } from "node:test";

import { KiroshiStandIn } from "../../tests/stand-ins/kiroshi.ts";
import { Kiroshi } from "./kiroshi.ts";

suite("a call of a person", () => {
  const ours = new KiroshiStandIn();
  const other = new KiroshiStandIn();
  let ahead = 0;
  let kiroshi: Kiroshi;
  before(async () => {
    await Promise.all([ours.start(), other.start()]);
    kiroshi = new Kiroshi(ours.url, () => Date.now() + ahead);
  });
  after(() => Promise.all([ours.stop(), other.stop()]));

  const checked = async ({ headers, body }: ReturnType<KiroshiStandIn["signed"]>, by = kiroshi): Promise<string> => {
    const call = await by.check(headers["kiroshi-signing-key"], headers["kiroshi-signature"], Buffer.from(body));
    return "code" in call ? call.code : call.action;
  };
  const caller = (changed: Record<string, unknown>): Record<string, unknown> => ({ caller: { ...(JSON.parse(ours.signed("x").body) as { caller: object }).caller, ...changed } });

  test("is taken when the Kiroshi that Broam knows signed it, also with a member that Broam does not know", async () => {
    assert.equal(await checked(ours.signed("overview")), "overview");
    assert.equal(await checked(ours.signed("overview", {}, { later: 1 })), "overview");
    assert.equal(ours.keysAsked, 1);
  });

  test("is refused when anything in it is not as it has to be", async () => {
    const signed = ours.signed("overview");
    assert.equal(await checked({ ...signed, body: signed.body.replace("Ana", "Bob") }), "unknown-kiroshi");
    assert.equal(await checked({ ...signed, headers: {} }), "unknown-kiroshi");
    assert.equal(await checked(other.signed("overview")), "unknown-kiroshi");
    assert.equal(await checked(ours.signed("overview", {}, { connection: "example.other" })), "other-caller");
    assert.equal(await checked(ours.signed("overview", {}, caller({ pluginId: "example.other" }))), "other-caller");
    for (const origin of ["agent", "job", "trigger"]) assert.equal(await checked(ours.signed("overview", {}, caller({ origin }))), "not-a-person");
    assert.equal(await checked(ours.signed("overview", {}, caller({ place: "server" }))), "not-a-person");
    assert.equal(await checked(ours.signed("overview", {}, { sentAt: new Date(Date.now() - 61_000).toISOString() })), "wrong-time");
    assert.equal(await checked(ours.signed("overview", {}, { sentAt: "soon" })), "wrong-time");
    assert.equal(await checked(ours.signed("overview", null)), "invalid-call");
  });

  test("asks Kiroshi for a key that it does not have once a minute at most", async () => {
    const before = ours.keysAsked;
    for (let call = 0; call < 5; call++) await checked(other.signed("overview"));
    assert.equal(ours.keysAsked, before);
    ahead = 61_000;
    for (let call = 0; call < 5; call++) await checked(other.signed("overview"));
    assert.equal(ours.keysAsked, before + 1);
    ahead = 0;
  });

  test("cannot be checked while Kiroshi does not give its key", async () => {
    other.isSilent = true;
    const later = new Kiroshi(other.url);
    assert.equal(await checked(other.signed("overview"), later), "cannot-check");
    await assert.rejects(later.readKey(), /does not answer\.$/u);
    other.isSilent = false;
    await later.readKey();
    assert.equal(await checked(other.signed("overview"), later), "overview");
  });

  test("retries signing-key reads once on a lost connection and stops after two", async () => {
    const fresh = new Kiroshi(other.url);
    let hits = 0;
    other.onHttp = (req) => {
      hits++;
      if (hits === 1) {
        req.socket.resetAndDestroy();
        return true;
      }
      return false;
    };
    try {
      await fresh.readKey();
      assert.equal(hits, 2);

      let midBodyHits = 0;
      other.onHttp = (req) => {
        midBodyHits++;
        if (midBodyHits === 1) {
          req.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 80\r\n\r\n{"fingerprint":"partial"', () => req.socket.destroy());
          return true;
        }
        return false;
      };
      await fresh.readKey();
      assert.equal(midBodyHits, 2);

      let doubleHits = 0;
      other.onHttp = (req) => {
        doubleHits++;
        req.socket.resetAndDestroy();
        return true;
      };
      await assert.rejects(fresh.readKey(), /does not answer\.$/u);
      assert.equal(doubleHits, 2);
    } finally {
      other.onHttp = undefined;
    }
  });
});
