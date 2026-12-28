import type { ServiceConfiguration } from "../interface/configuration.generated.ts";
import { serviceConfiguration } from "../interface/definitions.ts";
import { load, VAULT_ALIASES, type Given, type Loaded, type Program } from "./configuration.ts";

export const SERVICE: Program = {
  schema: serviceConfiguration(),
  prefix: "BROAM",
  file: "/etc/broam/config.yml",
  aliases: VAULT_ALIASES,
};

export type Configuration = ServiceConfiguration & Required<Pick<ServiceConfiguration, "pools" | "listen-address" | "state-dir">>;

export const loadService = (given: Given): Loaded<Configuration> => load<Configuration>(SERVICE, given);
