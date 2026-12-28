import type { ServiceConfiguration } from "../interface/configuration.generated.ts";
import { serviceConfiguration } from "../interface/definitions.ts";
import { load, type Given, type Loaded, type Program } from "./configuration.ts";

const address = (value: string) => ({ path: ["vault", "address"], value });
const token = (value: string) => ({ path: ["vault", "auth"], value: { mode: "token", token: { value } } });

export const SERVICE: Program = {
  schema: serviceConfiguration(),
  prefix: "BROAM",
  file: "/etc/broam/config.yml",
  aliases: { BAO_ADDR: address, VAULT_ADDR: address, BAO_TOKEN: token, VAULT_TOKEN: token },
};

export type Configuration = ServiceConfiguration & Required<Pick<ServiceConfiguration, "pools" | "listen-address" | "state-dir">>;

export const loadService = (given: Given): Loaded<Configuration> => load<Configuration>(SERVICE, given);
