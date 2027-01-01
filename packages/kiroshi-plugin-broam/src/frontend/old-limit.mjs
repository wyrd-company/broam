// The form that takes the place of a limit by type of work from Broam 0.1. It begins with what the limit was,
// lowered to what Unassigned has, because a budget sets its share aside and a limit did not.
import { pct, poolNameById, round1, workTypeLabel } from "./format.mjs";

/** What the form begins with: no more than Unassigned has on each provider, and what had to be lowered for that. */
export function formForLimit(limit, division) {
  const unassigned = division.budgets.find(({ id }) => id === "unassigned");
  const freeOn = (pool) => unassigned.pools.find((one) => one.pool === pool)?.share ?? unassigned.share;
  const only = new Map(limit.exceptions.map(({ pool, share }) => [pool, share]));
  // A limit on some providers alone has no general share, and a budget needs one.
  const general = limit.share ?? Math.max(...only.values());
  const share = Math.min(general, unassigned.share);
  const exceptions = [];
  const lowered = share < general && limit.share !== null ? [{ pool: null, share, was: general }] : [];
  for (const { id: pool } of division.pools) {
    const was = only.get(pool) ?? limit.share;
    if (was === null) continue;
    const here = round1(Math.min(was, freeOn(pool)));
    // What the general share comes to there by itself needs no share of its own.
    if (here !== Math.min(share, freeOn(pool))) exceptions.push({ pool, share: here });
    if (here < was && !(was === general && here === share)) lowered.push({ pool, share: here, was });
  }
  return {
    name: limit.name ?? workTypeLabel(limit["work-type"]),
    shareText: String(share),
    exceptions,
    covers: [{ kind: "work-type", "work-type": limit["work-type"] }],
    neverBorrows: true,
    lowered,
  };
}

/** Such as "Codex 4%, the limit was 5%", for as long as the person has left the shares as the form began. */
export function loweredLines(form, division) {
  const key = JSON.stringify([form.shareText, form.exceptions]);
  form.begunWith ??= key;
  if (form.begunWith !== key) return [];
  return (form.lowered ?? []).map(({ pool, share, was }) => `${pool === null ? "" : `${poolNameById(division, pool)} `}${pct(share)}, the limit was ${pct(was)}`);
}
