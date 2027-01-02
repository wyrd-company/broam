// The HTTP API of Broam 0.2, for the parts of the service, the hook and the plugin that still speak it.
import { readFileSync } from "node:fs";

import { apiValidators } from "../definitions.ts";

export const { apiValidator, payloadValidators } = apiValidators(() => readFileSync(new URL("./http-api.openapi.yml", import.meta.url), "utf8"));
