// The checks of `definition.ts` by what Broam 0.2 speaks, for the tests of what has not moved to 0.3 yet.
import { checksOf } from "./definition.ts";

export const { assertGateEvent, assertDefined, assertRequest, assertResult } = checksOf("../src/interface/v0-2");
