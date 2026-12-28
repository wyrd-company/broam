import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { asXolotl, close, running, total, type Running } from "../../tests/running.ts";
import { MONDAY, told, used, type Told } from "../../tests/told.ts";
import { Store } from "../store/store.ts";
import { DAY, HOUR, INTERVAL, WEEK, type Limit, type Seconds } from "./types.ts";

const CLAUDE = { provider: "claude", window: "7d", length: WEEK } as const;
const SHORT = { provider: "claude", window: "5h", length: 5 * HOUR } as const;

/** Ten days in which everything happens at random: work with and without a price, use from outside, an early reset, an outage, a changed allowance. */
function randomDays(random: () => number): ReadonlyMap<Limit, Told> {
  const to = MONDAY + 10 * DAY;
  const early = Math.floor(MONDAY + DAY + random() * 5 * DAY);
  const lost = MONDAY + random() * 9 * DAY;
  const lostFor = random() * 14 * HOUR;
  const doubled = MONDAY + random() * 10 * DAY;
  const idle = MONDAY + random() * 8 * DAY;
  const usage = new Map<Seconds, ReturnType<typeof used>[]>();
  for (let start = MONDAY; start < to; start += INTERVAL) {
    const isWorked = random() < 0.5 && !(start > idle && start < idle + DAY);
    usage.set(start, isWorked ? [used("a", random()), used("b", random() * 2), ...(random() < 0.2 ? [used("c", 0, { model: "claude-new-1", tokens: 900, unpricedTokens: 900 })] : [])] : []);
  }
  const outside = new Map([...usage.keys()].map((start) => [start, random() < 0.04 ? random() * 2 : 0]));
  const common = { from: MONDAY, to, work: (start: Seconds) => usage.get(start)!, outside: (start: Seconds) => outside.get(start)!, isRead: (at: Seconds) => at < lost || at > lost + lostFor };
  const weekly = told({ ...common, weeks: [{ start: MONDAY - Math.floor(random() * 5 * DAY), used: Math.floor(random() * 40) }, { start: early }, { start: early + WEEK }].filter(({ start }) => start < to), takes: (at) => (at < doubled ? 8 : 16) });
  const windows = Array.from({ length: 49 }, (_, index) => ({ start: MONDAY + 77 + index * 5 * HOUR }));
  const short = told({ ...common, weeks: [{ start: MONDAY + 77 - 5 * HOUR }, ...windows], takes: () => 3, length: 5 * HOUR });
  return new Map<Limit, Told>([[CLAUDE, weekly], [SHORT, short]]);
}

const addsUp = ({ pools }: Running): void => {
  for (const { state } of pools.latest.pools) if (state?.present) close(total(state.present) + state.notDivided, state.used ?? 0);
};
const settled = ({ store }: Running): unknown => [CLAUDE, SHORT].map((limit) => store.periodsOf(limit));

for (const seed of [1, 2, 3]) {
  test(`a pass changes nothing when it is repeated or interrupted, and all parts add up, in random days ${seed}`, async () => {
    let state = seed * 7919;
    const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
    const stories = randomDays(random);
    let now = MONDAY + 5 * HOUR;
    const source = asXolotl(stories, () => now);
    const steady = running(source, () => now);
    const folder = mkdtempSync(join(tmpdir(), "broam-pass-"));
    try {
      let broken = running(source, () => now, new Store(folder));
      let interruptions = 0;
      for (let step = 0; now < MONDAY + 10 * DAY; step++) {
        now += 3 * HOUR + Math.floor(random() * 4 * HOUR);
        await steady.look();
        addsUp(steady);
        const chance = random();
        if (chance < 0.3) continue;
        if (chance < 0.6) {
          // Broam is killed somewhere in a pass or in what it writes before it, and starts again on the same file.
          await broken.look().catch(() => undefined);
          broken.store.close();
          const store = new Store(folder);
          const left = { calls: Math.floor(random() * 6) };
          const failing = new Proxy(store, { get: (target, name) => { const value: unknown = Reflect.get(target, name, target); if (typeof value !== "function") return value; return (...given: unknown[]) => { if (["settle", "recordInterval", "setState", "setAccount"].includes(String(name)) && left.calls-- === 0) throw new Error("killed"); return Reflect.apply(value, target, given) as unknown; }; } });
          now += HOUR;
          await running(source, () => now, failing).look().catch((error: Error) => { assert.equal(error.message, "killed"); interruptions++; });
          store.close();
          broken = running(source, () => now, new Store(folder));
          await steady.look();
        }
        await broken.look();
        broken.pools.pass();
        addsUp(broken);
      }
      now = MONDAY + 10 * DAY;
      await steady.look();
      await broken.look();
      assert.ok(interruptions > 3, `it was interrupted ${interruptions} times`);
      assert.deepEqual(settled(broken), settled(steady));
      assert.deepEqual(broken.pools.latest, steady.pools.latest);
      assert.ok(steady.store.periodsOf(SHORT).length > 40 && steady.store.periodsOf(CLAUDE).length >= 1);
      for (const limit of [CLAUDE, SHORT]) {
        for (const period of steady.store.periodsOf(limit)) {
          close(total(period), period.divided);
          const last = stories.get(limit)?.readings.findLast((reading) => reading.at < period.end! && reading.at >= period.start);
          if (last !== undefined) assert.equal(period.divided, last.used, "a period that is over stays at the provider's last figure");
        }
      }
      broken.store.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
