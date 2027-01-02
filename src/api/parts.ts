import { createHash } from "node:crypto";

import { Refused } from "../budgets/budgets.ts";
import type { After, Next } from "../interface/v0-2/http-api.generated.ts";

/** How much of one answer Broam fills, in bytes. Kiroshi passes on 256 KiB, with what the call puts around the answer. */
export const ROOM = 200 * 1024;

/** A list that grows with the installation, with what each thing in it is found again by. */
interface List<Item> {
  readonly items: readonly Item[];
  readonly keyOf: (item: Item) => string;
}
type Lists = Readonly<Record<string, List<any>>>;
type Cut<Of extends Lists> = { readonly [Name in keyof Of]: Of[Name]["items"] };

export const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
/** A list with a function that gives each of its things' keys. */
export const list = <Item>(items: readonly Item[], keyOf: (item: Item) => string): List<Item> => ({ items, keyOf });
/** An ID can be longer than `after` may be. */
const shortOf = (key: string): string => createHash("sha256").update(key).digest("base64url").slice(0, 16);

/**
 * The part of some lists that fits into one answer beside what each part has, in the order of the lists, with where the
 * next part begins. A part goes on after the last thing of the one before, wherever that is by now, or from its place when
 * it is gone. One thing alone is always given, however large it is.
 */
export function inParts<Of extends Lists>(lists: Of, after: After | undefined, beside: object, room = ROOM): Cut<Of> & { readonly next: Next } {
  const names = Object.keys(lists);
  const from = after === undefined ? { list: 0, at: 0 } : placeOf(lists, names, after);
  const cut: Record<string, unknown[]> = Object.fromEntries(names.map((name) => [name, []]));
  let left = room - sizeOf({ ...beside, ...cut });
  let isEmpty = true;
  let last: After | null = null;
  for (let index = from.list; index < names.length; index++) {
    const name = names[index]!;
    const { items, keyOf } = lists[name]!;
    for (let at = index === from.list ? from.at : 0; at < items.length; at++) {
      left -= sizeOf(items[at]) + 1;
      if (left < 0 && !isEmpty) return { ...(cut as Cut<Of>), next: last };
      cut[name]!.push(items[at]);
      isEmpty = false;
      last = Buffer.from(JSON.stringify([name, at, shortOf(keyOf(items[at]))])).toString("base64url");
    }
  }
  return { ...(cut as Cut<Of>), next: null };
}

function placeOf(lists: Lists, names: readonly string[], after: After): { readonly list: number; readonly at: number } {
  try {
    const [name, at, key] = JSON.parse(Buffer.from(after, "base64url").toString()) as [string, number, string];
    const list = names.indexOf(name);
    if (list !== -1 && Number.isInteger(at) && at >= 0 && typeof key === "string") {
      const { items, keyOf } = lists[name]!;
      const found = items.findIndex((item) => shortOf(keyOf(item)) === key);
      return { list, at: found === -1 ? at : found + 1 };
    }
  } catch {
    // Nobody but Broam makes one, so what else is wrong with it does not matter.
  }
  throw new Refused("invalid-call", "after: Broam gave no such place. Begin again without it.");
}
