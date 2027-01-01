import assert from "node:assert/strict";
import { test } from "node:test";

import { drawsOn, fullNameOf, insideOf, isLimit, isShortOf, itsOf, kindOf, nameOf, partsInVain, rankOf, windowNameOf } from "./limits.ts";
import { DAY, HOUR, MINUTE, WEEK, type Limit } from "./types.ts";

const limit = (provider: Limit["provider"], window: string, length: number | null = WEEK): Limit => ({ provider, account: "one", window, length });
const CLAUDE = [limit("claude", "5h", 5 * HOUR), limit("claude", "7d"), limit("claude", "7d-fable")];
const CODEX = [limit("codex", "7d")];
const ANTIGRAVITY = [limit("antigravity", "gemini-5h", 5 * HOUR), limit("antigravity", "gemini-weekly"), limit("antigravity", "3p-5h", 5 * HOUR), limit("antigravity", "3p-weekly")];
const ALL = [...CLAUDE, ...CODEX, ...ANTIGRAVITY];

/** The windows that a provider's model draws on. */
const windows = (provider: Limit["provider"], model: string | null, corrections: Parameters<typeof drawsOn>[3] = []): string[] => ALL.filter((one) => one.provider === provider && drawsOn(one, model, ALL, corrections)).map(({ window }) => window);

test("a model draws on its provider's own windows and on those of its family", () => {
  assert.deepEqual(windows("claude", "claude-opus-5-6"), ["5h", "7d"]);
  assert.deepEqual(windows("claude", "claude-fable-5-2"), ["5h", "7d", "7d-fable"]);
  assert.deepEqual(windows("codex", "gpt-6.2-sol"), ["7d"]);
  assert.deepEqual(windows("antigravity", "gemini-3.8-flash"), ["gemini-5h", "gemini-weekly"]);
  assert.deepEqual(windows("antigravity", "claude-sonnet-5-6"), ["3p-5h", "3p-weekly"]);
});

test("a request that names no model draws on what every model draws on", () => {
  assert.deepEqual(windows("claude", null), ["5h", "7d"]);
  assert.deepEqual(windows("antigravity", null), []);
});

test("the configuration corrects which models draw on a window", () => {
  const corrections = [{ provider: "claude", window: "7d-fable", models: ["claude-fable-*", "claude-myth-1"] }] as const;
  assert.deepEqual(windows("claude", "claude-myth-1", corrections), ["5h", "7d", "7d-fable"]);
  assert.deepEqual(windows("claude", "claude-myth-1-mini", corrections), ["5h", "7d"]);
});

test("a window of a week is weekly, a shorter one than a day is short, and any other is only shown", () => {
  assert.deepEqual([WEEK, WEEK - 60, 5 * HOUR, DAY, 30 * DAY, null].map((length) => kindOf(limit("codex", "x", length))), ["weekly", "weekly", "short", "other", "other", "other"]);
});

test("a limit is named by its real length, also one that is given a minute short", () => {
  assert.deepEqual([MINUTE, 15 * MINUTE, 29 * MINUTE, HOUR, 90 * MINUTE, 299 * MINUTE, DAY, 36 * HOUR].map((length) => windowNameOf(limit("codex", "x", length))), ["1-minute limit", "15-minute limit", "29-minute limit", "1-hour limit", "1.5-hour limit", "5-hour limit", "1-day limit", "1.5-day limit"]);
});

test("a window without a length worth the name is no limit, and one whose length nobody says is", () => {
  assert.deepEqual([0, -MINUTE, MINUTE - 1, MINUTE, null].map((length) => isLimit({ length })), [false, false, false, true, true]);
});

test("a short window belongs to the weekly ones of the same models", () => {
  const shortOf = (weekly: Limit): string[] => ALL.filter((one) => kindOf(one) === "short" && isShortOf(one, weekly)).map(({ window }) => window);
  assert.deepEqual(shortOf(CLAUDE[2]!), ["5h"]);
  assert.deepEqual(shortOf(ANTIGRAVITY[1]!), ["gemini-5h"]);
  assert.deepEqual(shortOf(ANTIGRAVITY[3]!), ["3p-5h"]);
});

test("each weekly pool has a name of its own", () => {
  assert.deepEqual(ALL.filter((one) => kindOf(one) === "weekly").map(nameOf), ["Claude", "Claude Fable", "Codex", "Gemini models", "Claude and GPT models"]);
  assert.deepEqual(ALL.filter((one) => kindOf(one) === "weekly").map(fullNameOf), ["Claude", "Claude Fable", "Codex", "Antigravity's Gemini models", "Antigravity's Claude and GPT models"]);
  // One that Broam does not know is told apart by its own word, and comes before what has no group.
  const unknown = limit("antigravity", "imagen-weekly");
  assert.deepEqual([nameOf(unknown), fullNameOf(unknown), itsOf(unknown, "week"), rankOf(unknown)], ["Imagen models", "Antigravity's Imagen models", "the week for Antigravity's Imagen models", 0]);
  assert.deepEqual([windowNameOf(CLAUDE[0]!), windowNameOf(limit("codex", "monthly", 30 * DAY)), windowNameOf(limit("codex", "tertiary", null))], ["5-hour limit", "30-day limit", "tertiary limit"]);
});

test("a limit for one family of models is inside that of the whole account, as a part that is known, set or not known", () => {
  const [week, fable, myth, hours] = [limit("claude", "7d"), limit("claude", "7d-fable"), limit("claude", "7d-myth"), limit("claude", "5h", 5 * HOUR)];
  const antigravity = [limit("antigravity", "gemini-weekly"), limit("antigravity", "3p-weekly")];
  const limits = [week, fable, myth, hours, ...antigravity];
  assert.deepEqual(limits.map((one) => insideOf(one, limits, [])), [null, { pool: "claude/7d", part: 50 }, { pool: "claude/7d", part: null }, null, null, null]);
  assert.deepEqual([insideOf(fable, limits, [{ provider: "claude", window: "7d-fable", part: 40 }])!.part, insideOf(fable, limits, [{ provider: "claude", window: "7d-fable", models: ["x"] }])!.part, insideOf(myth, limits, [{ provider: "claude", window: "7d-myth", part: 20 }])!.part], [40, 50, 20]);
  assert.equal(insideOf(fable, [fable], []), null, "the limit of the whole account was not read");
  assert.equal(drawsOn(fable, "claude-fable-5-2", limits, [{ provider: "claude", window: "7d-fable", part: 40 }]), true, "a part says nothing of the models");
  assert.deepEqual(partsInVain(limits, [{ provider: "claude", window: "7d-fable", part: 40 }, { provider: "claude", window: "7d", part: 40 }, { provider: "codex", window: "7d", part: 40 }, { provider: "antigravity", window: "3p-weekly", models: ["x"] }]), ["claude/7d"]);
});
