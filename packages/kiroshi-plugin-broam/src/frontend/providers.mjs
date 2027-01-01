// The API expresses every reading in the pool's own units. Convert only for display.
import { round1 } from "./format.mjs";

export function partOfWeek(pool, value) {
  if (value == null || pool.inside?.part == null) return value;
  return round1(value * pool.inside.part / 100);
}

export function providerPools(division, first) {
  if (first === null) return [null];
  const provider = division.pools.find((p) => p.id === first)?.provider;
  return division.pools.filter((p) => p.provider === provider).map((p) => p.id);
}

export function expectsReset(pool) {
  const state = pool["expected-reset"]?.state;
  return state === "expected" || state === "due";
}

export function forecastEnd(pool) {
  return expectsReset(pool) ? " by expected reset" : " by reset";
}

function beforePlan(pool, at) {
  return Date.parse(at) < Date.parse(pool["plan-until"] ?? pool["resets-at"]);
}

export function shareWarning(pool, own) {
  if (!pool["began-at"] || !own) return false;
  return own.state === "closed" ||
    (own.share > 0 && own.used >= 0.9 * own.share && beforePlan(pool, own["runs-out-at"]));
}

export function stopTime(pool, division) {
  if (!pool["began-at"]) return Infinity;
  const reserve = division.reserve.pools.find((r) => r.pool === pool.id);
  if (pool.used != null && reserve?.left != null && pool.used >= 100 - reserve.left) return -Infinity;
  const at = pool["reaches-reserve-at"];
  return beforePlan(pool, at) ? Date.parse(at) : Infinity;
}

export function pressingProvider(division) {
  let first = Infinity;
  let provider = null;
  for (const pool of division.pools) {
    for (const budget of division.budgets) {
      const own = budget.pools.find((bp) => bp.pool === pool.id)?.own;
      if (!shareWarning(pool, own)) continue;
      if (own.state === "closed") return pool.provider;
      const time = Date.parse(own["runs-out-at"]);
      if (time < first) {
        first = time;
        provider = pool.provider;
      }
    }
  }
  return provider;
}

export function insideFirst(pool, division, budget = null) {
  if (!pool.inside) return true;
  const outer = division.pools.find((p) => p.id === pool.inside.pool);
  if (!outer) return true;
  if (!budget) return stopTime(pool, division) < stopTime(outer, division);
  const own = (p) => budget.pools.find((bp) => bp.pool === p.id)?.own;
  const ends = (p) => {
    const at = own(p)?.["runs-out-at"];
    return beforePlan(p, at) ? Date.parse(at) : Infinity;
  };
  return own(pool)?.state === "closed" || ends(pool) < ends(outer);
}

export function providerColumns(page, division, state) {
  const first = state.wide ? pressingProvider(division) : null;
  const byId = new Map(division.pools.map((p) => [p.id, p]));
  return page.providers.map((provider) => {
    const pools = provider.pools.map((id) => byId.get(id)).filter(Boolean);
    const open = state.columns.get(provider.id) ?? provider.id === first;
    const groups = pools.filter((p) => !p.inside).map((p) => [p, ...pools.filter((child) => child.inside?.pool === p.id)]);
    return { ...provider, pools, groups, open, weight: Math.max(1, groups.length) * (open ? 1.5 : 1) };
  });
}
