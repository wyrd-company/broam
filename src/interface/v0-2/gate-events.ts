// Keeps the events that a reader knows apart from those of a type that came later.
import type { BroamEvent, KnownEvent } from "./gate-events.generated.ts";

const KNOWN_TYPES: Readonly<Record<KnownEvent["type"], true>> = {
  "broam.gate.opened": true,
  "broam.gate.narrowed": true,
  "broam.gate.closed": true,
  "broam.gate.removed": true,
  "broam.ready.released": true,
  "broam.reset.due": true,
};

/** Whether this reader knows the event's type. Ask it first, and `type` then says which event it is. Ignore any other. */
export const isKnownEvent = (event: BroamEvent): event is KnownEvent => Object.hasOwn(KNOWN_TYPES, event.type);
