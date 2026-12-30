import { time, timeOrNull } from "../api/words.ts";
import type { ResetEvent } from "../interface/gate-events.generated.ts";
import { dueResets } from "../pools/held-resets.ts";
import { providerName } from "../pools/limits.ts";

/** What there is to say of the resets that providers hold. The ID follows from the reset, why it is due and the week, so that each is said once, also when another pool runs out first by now. */
export const resetEvents = (...[resets, pools, now]: Parameters<typeof dueResets>): ResetEvent[] =>
  dueResets(resets, pools, now).flatMap(({ provider, expiresAt, due }) => {
    if (due === null) return [];
    const why = due.because === "runs-out" ? `${due.because}:${due.week}` : due.because;
    return [{ id: `reset:${provider}:${expiresAt ?? "never"}:${why}`, type: "broam.reset.due", at: time(now), provider: { id: provider, name: providerName(provider) }, because: due.because, "claim-by": time(due.claimBy), "expires-at": timeOrNull(expiresAt), pool: due.because === "runs-out" ? due.pool : null }];
  });
