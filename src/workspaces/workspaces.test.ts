import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { Xolotl } from "../sources/xolotl.ts";
import { Store } from "../store/store.ts";
import { Workspaces, type Writer } from "./workspaces.ts";

test("a session that takes long to end does not put an older address in the place of a newer one", async () => {
  const store = new Store(null);
  const now = (): number => MONDAY;
  const token = (name: string): string => createHash("sha256").update(name).digest("hex");
  for (const name of ["one", "two", "three"]) store.join({ workspace: "env-1", name: "build-box", address: `http://${name}:3773`, clients: ["agents/box"], token: token(name), session: name }, now());

  /** Every connection there was, by its address. Each ends when it is let, some time after it was asked to. */
  const connections: { readonly address: string; isOpen: boolean; readonly end: PromiseWithResolvers<void> }[] = [];
  const open = (): string[] => connections.filter(({ isOpen }) => isOpen).map(({ address }) => address);
  const connect = ({ address }: { readonly address: string }): T3Code => {
    const connection = { address, isOpen: true, end: Promise.withResolvers<void>() };
    connections.push(connection);
    const close = async (): Promise<void> => {
      await connection.end.promise;
      connection.isOpen = false;
    };
    return { address, follow: async () => undefined, close } as unknown as T3Code;
  };
  const silent = { good: () => undefined, bad: () => undefined, plain: () => undefined };
  const unused = { saveProjects: () => undefined, saveThreads: () => undefined, saveSessions: () => undefined, takeLimits: () => undefined, join: () => undefined, renewSession: () => false };
  const workspaces = new Workspaces(store, { ...unused, workspaceOf: (name) => store.workspaceOf(name, now()) }, {} as Xolotl, { heard: () => undefined, isLimited: () => false }, silent, now, connect);
  workspaces.start();
  assert.deepEqual(open(), ["http://one:3773"]);

  assert.equal(await workspaces.authenticate("two"), "env-1");
  assert.equal(await workspaces.authenticate("three"), "env-1");
  assert.equal(await workspaces.authenticate("two"), null);
  // The first connection ends long after both changes were asked for. The others end as soon as they are asked to.
  await new Promise(setImmediate);
  for (let turn = 0; turn < 20; turn++) {
    for (const { end } of connections) end.resolve();
    await new Promise(setImmediate);
  }
  assert.deepEqual(open(), ["http://three:3773"]);
  await workspaces.stop();
  assert.deepEqual(open(), [], "nothing that was followed on the way is left");
});

test("a server that takes long to answer does not keep Broam from looking at the others", async () => {
  const store = new Store(null);
  const now = (): number => MONDAY;
  for (const id of ["slow", "well"]) store.join({ workspace: id, name: id, address: `http://${id}:3773`, clients: [`agents/${id}`], token: createHash("sha256").update(id).digest("hex"), session: id }, now());
  const looked: string[] = [];
  const answers = Promise.withResolvers<void>();
  const connect = ({ id }: { readonly id: string }): T3Code => {
    const check = async (): Promise<string> => {
      looked.push(id);
      if (id === "slow") await answers.promise;
      return "there";
    };
    return { follow: async () => undefined, close: async () => undefined, check, refreshLimits: async () => undefined } as unknown as T3Code;
  };
  const silent = { good: () => undefined, bad: () => undefined, plain: () => undefined };
  const workspaces = new Workspaces(store, {} as Writer, {} as Xolotl, { heard: () => undefined, isLimited: () => false }, silent, now, connect);
  workspaces.start();
  const first = workspaces.look();
  await new Promise(setImmediate);
  await workspaces.look();
  assert.deepEqual(looked, ["slow", "well", "well"]);
  answers.resolve();
  await first;
  await workspaces.look();
  assert.deepEqual(looked, ["slow", "well", "well", "slow", "well"]);
  await workspaces.stop();
});
