import { time, timeOrNull } from "../api/words.ts";
import type { ResetEvent } from "../interface/v0-2/gate-events.generated.ts";
import { dueResets } from "../pools/held-resets.ts";
import { providerName } from "../pools/limits.ts";

/** What there is to say of the resets that providers hold. The ID follows from the reset, why it is due and the week, so that each is said once, also when another pool is down to its reserve by now. */
export const resetEvents = (...[resets, pools, now]: Parameters<typeof dueResets>): ResetEvent[] =>
  dueResets(resets, pools, now).flatMap(({ provider, expiresAt, refills, name, pools: refilled, due }) => {
    if (due === null) return [];
    const why = due.because === "runs-out" ? `${due.because}:${due.week}` : due.because;
    const what = refills === null ? "" : `${refills.join("+")}:`;
    return [{ id: `reset:${provider}:${expiresAt ?? "never"}:${what}${why}`, type: "broam.reset.due", at: time(now), provider: { id: provider, name: providerName(provider) }, name, refills: refilled, because: due.because, "claim-by": time(due.claimBy), "expires-at": timeOrNull(expiresAt), pool: due.because === "runs-out" ? due.pool : null }];
  });
