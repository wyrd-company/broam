import type { HookConfiguration } from "../interface/configuration.generated.ts";
import { hookConfiguration } from "../interface/definitions.ts";
import { load, VAULT_ALIASES, type Given, type Loaded, type Program } from "./configuration.ts";

export const HOOK: Program = {
  schema: hookConfiguration(),
  prefix: "BROAM_HOOK",
  file: "/etc/broam/hook.yml",
  userFile: "broam/hook.yml",
  aliases: VAULT_ALIASES,
};

export const loadHook = (given: Given): Loaded<HookConfiguration> => load<HookConfiguration>(HOOK, given);
