import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Stands in for a Kiroshi Controller: it gives its public key, and signs calls as its guide to signed calls says. */
export class KiroshiStandIn {
  url = "";
  isSilent = false;
  keysAsked = 0;
  /** Optional HTTP request interceptor for tests; returning `true` stops further handling (e.g. after resetting the socket). */
  onHttp: ((request: IncomingMessage) => boolean | void | Promise<boolean | void>) | undefined;
  readonly #keys = generateKeyPairSync("ml-dsa-44");
  readonly #server: Server;

  constructor() {
    this.#server = createServer((request, response) => {
      void (async () => {
        if (this.onHttp !== undefined && (await this.onHttp(request)) === true) return;
        if (this.isSilent || request.url !== "/api/v1/signing-key") return void request.socket.destroy();
        this.keysAsked++;
        response.setHeader("content-type", "application/json").end(JSON.stringify({ algorithm: "ML-DSA-44", fingerprint: this.fingerprint, publicKey: this.#publicKey.toString("base64url") }));
      })();
    });
    // In-process stand-in shares an event loop with synchronous test passes; `stop()` closes all connections.
    this.#server.keepAliveTimeout = 0;
  }

  async start(): Promise<this> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, "close");
  }

  get #publicKey(): Buffer {
    return this.#keys.publicKey.export({ format: "der", type: "spki" });
  }

  get fingerprint(): string {
    return createHash("sha256").update(this.#publicKey).digest("hex");
  }

  /** A call as Kiroshi sends it for a signed-in person. `changed` is what is different in it. */
  signed(action: string, payload: unknown = {}, changed: Record<string, unknown> = {}): { readonly method: "POST"; readonly headers: Record<string, string>; readonly body: string } {
    const caller = { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "248289761001", name: "Ana Lee" } };
    const body = JSON.stringify({ connection: "wyrd.broam.service", sentAt: new Date(Date.now()).toISOString(), caller, action, payload, ...changed });
    const signature = sign(null, Buffer.from(`kiroshi-connection-call-v1\n${body}`), this.#keys.privateKey).toString("base64url");
    return { method: "POST", headers: { "content-type": "application/json", "kiroshi-signing-key": this.fingerprint, "kiroshi-signature": signature }, body };
  }
}
