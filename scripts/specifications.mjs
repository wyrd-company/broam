// Reads the definitions in docs/specifications/, for the type generator and the checks.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const json = (name) => JSON.parse(read(`docs/specifications/${name}`));

/** The OpenAPI document, with every alias of the YAML resolved. */
export const httpApi = () => parse(read("docs/specifications/http-api.openapi.yml"));
export const agentTools = () => json("agent-tools.schema.v1.json");
export const gateEvents = () => json("gate-events.schema.v1.json");
export const serviceConfiguration = () => json("configuration.service.schema.v1.json");
export const hookConfiguration = () => json("configuration.hook.schema.v1.json");
/** What Broam 0.2 speaks, for the code that has not moved to the definitions above yet. */
export const v0_2 = {
  httpApi: () => parse(read("src/interface/v0-2/http-api.openapi.yml")),
  agentTools: () => JSON.parse(read("src/interface/v0-2/agent-tools.schema.v1.json")),
  gateEvents: () => JSON.parse(read("src/interface/v0-2/gate-events.schema.v1.json")),
};
export const readYaml = (name) => parse(read(name));
export { read };

/** The actions of `POST /v1/people`: each with the schemas of its payload and its result. */
export const peopleActions = (api) =>
  api.components.schemas.PeopleCall.oneOf.map((call) => ({
    action: call.properties.action.const,
    payload: call.properties.payload,
    result: call["x-result"],
  }));

/** Whether a schema is a list of values that can grow: the values there are, and any other text. */
export const isOpen = ({ anyOf }) => anyOf?.length === 2 && anyOf[0].enum !== undefined && anyOf[1].type === "string";
