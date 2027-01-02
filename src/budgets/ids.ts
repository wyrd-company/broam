import { randomBytes } from "node:crypto";

import type { Seconds } from "../pools/types.ts";

const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID: 48 bits of time and 80 random ones, so that no two are ever the same and a later one sorts after an earlier one. */
export function ulid(at: Seconds): string {
  let value = (BigInt(Math.floor(at * 1000)) << 80n) | BigInt(`0x${randomBytes(10).toString("hex")}`);
  let text = "";
  for (let count = 0; count < 26; count++) {
    text = DIGITS[Number(value & 31n)]! + text;
    value >>= 5n;
  }
  return text;
}
