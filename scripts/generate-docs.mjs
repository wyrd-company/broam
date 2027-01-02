// Generates docs/user/configuration.md from docs/specifications/configuration.{service,hook}.schema.v1.json,
// docs/user/agent-tools.md from docs/specifications/agent-tools.schema.v1.json, and under
// docs/user/definitions/ the published copies of the definitions that people configure and build against.
//
//   node scripts/generate-docs.mjs           write the files
//   node scripts/generate-docs.mjs --check   fail when a generated file differs from its schema
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentTools, hookConfiguration, read, ROOT, serviceConfiguration } from "./specifications.mjs";

const SERVICE_SCHEMA_SRC = "docs/specifications/configuration.service.schema.v1.json";
const HOOK_SCHEMA_SRC = "docs/specifications/configuration.hook.schema.v1.json";
/** The definitions that are published as they are. */
const PUBLISHED = [SERVICE_SCHEMA_SRC, HOOK_SCHEMA_SRC, "docs/specifications/http-api.openapi.yml", "docs/specifications/gate-events.schema.v1.json"];
const CONFIG_DOC = "docs/user/configuration.md";
const TOOLS_DOC = "docs/user/agent-tools.md";

/** Resolve a local `$ref` within `root`, merging sibling overrides (same rule as `src/configuration/settings.ts`). */
function resolveRef(part, root) {
  if (part.$ref === undefined) return part;
  const { $ref, ...beside } = part;
  const name = $ref.split("/").at(-1);
  const shared = root.$defs?.[name];
  if (shared === undefined) throw new Error(`Unknown schema $ref: ${$ref}`);
  return { ...shared, ...beside };
}

/** Human-readable type summary for a schema node. */
function formatType(part, root) {
  const full = resolveRef(part, root);
  if ("const" in full) return `\`${JSON.stringify(full.const)}\``;
  if (full.enum !== undefined) return full.enum.map((v) => `\`${v}\``).join(", ");
  if (full.oneOf !== undefined) {
    const names = full.oneOf.map((choice) => choice.$ref?.split("/").at(-1) ?? formatType(choice, root));
    return `one of ${names.join(", ")}`;
  }
  if (full.type === "object" && typeof full.additionalProperties === "object") return `map of names to ${formatType(full.additionalProperties, root)}`;
  if (full.type === "array") {
    const itemType = formatType(full.items, root);
    return `array of ${itemType}`;
  }
  if (full.type === "string" && full.pattern !== undefined) {
    if (part.$ref === "#/$defs/HttpUrl") return "HTTP/HTTPS URL";
    if (full.pattern.startsWith("^(https://")) return "HTTPS URL (or localhost HTTP)";
    if (full.pattern === "^([1-9]|10)s$") return "duration (`1s` to `10s`)";
    if (full.pattern.endsWith("(m|h|d)$")) return "duration (`<n>m`, `<n>h` or `<n>d`)";
    if (full.pattern.startsWith("^(nats|tls)://")) return "`nats://` or `tls://` URL";
    if (full.pattern.startsWith("^(https?|unix)://")) return "`http://`, `https://`, or `unix://` URL";
    if (full.pattern.includes("(ms|s)")) return "duration (`<n>ms` or `<n>s`)";
    if (full.pattern.includes("[0-9A-Fa-f:.]")) return "`host:port`";
    return "string";
  }
  if (part.$ref === "#/$defs/Path") return "path";
  return [full.type ?? "object"].flat().join(" or ");
}

/** Escape pipe characters and collapse whitespace for Markdown table cells. */
const cell = (text) => String(text ?? "—").replaceAll("|", "\\|").replace(/\s+/gu, " ").trim();

/** Cross-tool environment variable aliases declared in `src/configuration/configuration.ts`. */
function aliasesFor(path) {
  const dotted = path.join(".");
  if (dotted === "vault.address") return ["`BAO_ADDR`", "`VAULT_ADDR`"];
  if (dotted === "vault.auth.token.value") return ["`BAO_TOKEN`", "`VAULT_TOKEN`"];
  return [];
}

/**
 * Walk a configuration schema and emit flat rows matching `src/configuration/settings.ts`,
 * plus file-only array-of-object entries like `pools`.
 */
function collectRows(schema, prefix) {
  const rows = [];
  const byKey = new Map();

  const walk = (part, path, requiredHere, inUnion = false, parentDesc = "") => {
    const full = resolveRef(part, schema);
    const isUnion = full.oneOf !== undefined;
    const choices = isUnion ? full.oneOf.map((c) => resolveRef(c, schema)) : [full];

    for (const choice of choices) {
      if (choice.properties !== undefined) {
        const reqSet = new Set(choice.required ?? []);
        for (const [name, prop] of Object.entries(choice.properties)) {
          const nextPath = [...path, name];
          const propResolved = resolveRef(prop, schema);
          const nextInUnion = inUnion || isUnion;
          const isReqHere = reqSet.has(name);
          const reqLabel = requiredHere && !nextInUnion && isReqHere ? "Yes" : nextInUnion && isReqHere ? "When chosen" : "No";
          const nextParentDesc = propResolved.description ?? parentDesc;

          if (propResolved.type === "array" && resolveRef(propResolved.items, schema).properties !== undefined) {
            const key = nextPath.join(".");
            if (!byKey.has(key)) {
              const row = {
                path: key,
                type: formatType(prop, schema),
                defaultVal: propResolved.default !== undefined ? `\`${JSON.stringify(propResolved.default)}\`` : "—",
                required: reqLabel,
                envVar: "File only",
                cliFlag: "File only",
                description: propResolved.description ?? "",
              };
              byKey.set(key, row);
              rows.push(row);
            }
            const itemSchema = resolveRef(propResolved.items, schema);
            const itemReq = new Set(itemSchema.required ?? []);
            for (const [itemName, itemProp] of Object.entries(itemSchema.properties)) {
              const itemKey = `${key}[].${itemName}`;
              if (byKey.has(itemKey)) continue;
              const itemFull = resolveRef(itemProp, schema);
              const itemRow = {
                path: itemKey,
                type: formatType(itemProp, schema),
                defaultVal: itemFull.default !== undefined ? `\`${JSON.stringify(itemFull.default)}\`` : "—",
                required: itemReq.has(itemName) ? "Per item" : "No",
                envVar: "File only",
                cliFlag: "File only",
                description: itemFull.description ?? "",
              };
              byKey.set(itemKey, itemRow);
              rows.push(itemRow);
            }
            continue;
          }

          if (propResolved.properties !== undefined || propResolved.oneOf !== undefined) {
            walk(prop, nextPath, requiredHere && !nextInUnion && isReqHere, nextInUnion, nextParentDesc);
          } else {
            const key = nextPath.join(".");
            const existing = byKey.get(key);
            if (existing !== undefined) {
              // Merge const values across oneOf variants (for example vault.auth.mode: "none", "token", "approle").
              if ("const" in propResolved) {
                const literal = `\`${JSON.stringify(propResolved.const)}\``;
                if (!existing.type.includes(literal)) existing.type = `${existing.type}, ${literal}`;
                existing.defaultVal = "—";
                existing.description = parentDesc || existing.description;
              }
              continue;
            }
            const kebab = nextPath.join("-");
            const envName = `\`${prefix}_${kebab.replaceAll("-", "_").toUpperCase()}\``;
            const aliases = aliasesFor(nextPath);
            const envDisplay = aliases.length > 0 ? `${envName} (or ${aliases.join(", ")})` : envName;
            const flagDisplay = nextPath.at(-1) === "value" ? "None (file or env only)" : `\`--${kebab}\``;
            const defaultVal = propResolved.default !== undefined ? `\`${JSON.stringify(propResolved.default)}\`` : "—";
            const isMap = propResolved.type === "object"; // Its names are a person's own, so no variable or flag can have them.
            const row = {
              path: key,
              type: formatType(prop, schema),
              defaultVal,
              required: reqLabel,
              envVar: isMap ? "File only" : envDisplay,
              cliFlag: isMap ? "File only" : flagDisplay,
              description: propResolved.description ?? parentDesc,
            };
            byKey.set(key, row);
            rows.push(row);
          }
        }
      }
    }
  };

  walk(schema, [], true);
  return rows;
}

function renderTable(rows) {
  const header = "| Setting | Type | Default | Required | Environment variable | CLI flag | Description |";
  const sep = "| --- | --- | --- | --- | --- | --- | --- |";
  const body = rows.map(
    (r) =>
      `| \`${cell(r.path)}\` | ${cell(r.type)} | ${cell(r.defaultVal)} | ${cell(r.required)} | ${cell(r.envVar)} | ${cell(r.cliFlag)} | ${cell(r.description)} |`,
  );
  return [header, sep, ...body].join("\n");
}

function renderSectionOverview(schema) {
  return Object.entries(schema.properties)
    .map(([name, prop]) => {
      const full = resolveRef(prop, schema);
      const req = (schema.required ?? []).includes(name) ? " (required)" : "";
      return `- \`${name}\`${req}: ${cell(full.description ?? "")}`;
    })
    .join("\n");
}

function renderSecretSources(schema) {
  const defs = schema.$defs;
  const secretSources = [
    ["`file`", defs.FileSecret.properties.file.description],
    ["`vault`", defs.VaultSecret.properties.vault.description],
    ["`command`", `${defs.CommandSecret.properties.command.description} Default timeout: \`${defs.CommandSecret.properties.timeout.default}\`.`],
    ["`value`", `${defs.ValueSecret.properties.value.description} No CLI flag is generated for \`*.value\` so secrets are never passed on a command line.`],
  ];
  return secretSources.map(([name, desc]) => `- ${name}: ${cell(desc)}`).join("\n");
}

function renderVaultModes(schema) {
  const defs = schema.$defs;
  const modes = [
    ["`none`", defs.NoSignIn.properties.mode.description],
    ["`token`", `${defs.TokenSignIn.properties.mode.description} ${defs.TokenSignIn.properties.token.description}`],
    ["`approle`", `${defs.AppRoleSignIn.properties.mode.description} Requires \`role-id\` and \`secret-id\`.`],
  ];
  return modes.map(([name, desc]) => `- ${name}: ${cell(desc)}`).join("\n");
}

function buildConfigMarkdown(service, hook) {
  const serviceRows = collectRows(service, "BROAM");
  const hookRows = collectRows(hook, "BROAM_HOOK");

  return [
    "---",
    "title: Configuration reference",
    "product: broam",
    "---",
    "",
    "<!-- Generated by scripts/generate-docs.mjs from docs/specifications/configuration.service.schema.v1.json and docs/specifications/configuration.hook.schema.v1.json. Do not edit by hand; update the schema and run `task generate`. -->",
    "",
    "# Configuration reference",
    "",
    "Broam has two programs with separate YAML configuration files: the Broam service (`broam serve`) and the workspace hook (`broam-hook`). Both are validated strictly against their JSON Schemas before anything starts. Budgets, shares, the reserve, workspaces, and people are runtime data managed on Broam's pages in T3 Code rather than configuration settings.",
    "",
    "Downloadable definitions and validated starter examples:",
    "",
    "- Service schema: [configuration.service.schema.v1.json](definitions/configuration.service.schema.v1.json)",
    "- Hook schema: [configuration.hook.schema.v1.json](definitions/configuration.hook.schema.v1.json)",
    "- Minimal service file: [config-minimal.yml](examples/config-minimal.yml)",
    "- Full service file: [config.yml](examples/config.yml)",
    "- Docker Compose file: [compose.yml](examples/compose.yml)",
    "- Full hook file: [hook.yml](examples/hook.yml)",
    "",
    "## Sources and precedence",
    "",
    "Settings are merged from lowest precedence to highest:",
    "",
    "1. Built-in schema defaults.",
    "2. Machine-wide file: `/etc/broam/config.yml` for `broam serve`, or `/etc/broam/hook.yml` for `broam-hook`.",
    "3. User file (`broam-hook` only): `$XDG_CONFIG_HOME/broam/hook.yml`, or `~/.config/broam/hook.yml` when `XDG_CONFIG_HOME` is unset.",
    "4. Environment variables (`BROAM_*` for the service, `BROAM_HOOK_*` for the hook, plus cross-tool OpenBao aliases `BAO_ADDR`, `VAULT_ADDR`, `BAO_TOKEN`, and `VAULT_TOKEN`).",
    "5. Command-line flags (`--<setting-path>`).",
    "",
    "Pass `-c <file>` or `--config <file>`, or set `BROAM_CONFIG` (service) or `BROAM_HOOK_CONFIG` (hook), to load one specific file in place of the default locations. A named file must exist.",
    "",
    "Rules shared by both programs:",
    "",
    "- **Strict keys:** Every source is validated against the schema on its own, and the merged result is validated as a whole. Unknown or misspelled keys fail immediately with the file or source name and path.",
    "- **Relative paths:** A relative path starts at the folder of the file it appears in, or at the current working folder when given in an environment variable or flag. `~/` expands to the current user's home folder.",
    "- **Whole-unit overrides:** Each secret object and `vault.auth` are replaced as a whole by a higher-precedence source rather than merged key by key.",
    "- **OpenBao sign-in scoping:** A `vault.auth` setting applies only to the `vault.address` active where it was set. Changing `vault.address` at a higher layer clears an inherited `vault.auth` so credentials are never sent to a different server.",
    "- **List values:** Array settings passed in an environment variable or flag use JSON array syntax (for example `[\"command\",\"arg\"]`). `pools` and `kynes.pinned-keys` can only be set in the YAML file.",
    "- **Container health checks:** The container image's built-in health check resolves `listen-address` from `/etc/broam/config.yml` and environment variables, not from flags passed on the container's command line. Configure the container through the file or environment variables.",
    "",
    "## Broam service (`broam serve`)",
    "",
    cell(service.description),
    "",
    "### Top-level sections",
    "",
    renderSectionOverview(service),
    "",
    "### Service settings",
    "",
    renderTable(serviceRows),
    "",
    "### NATS rights and the stream",
    "",
    "A NATS user that is for Broam alone needs these rights and no others:",
    "",
    // tests/nats-rights.test.ts reads this table, and tries it against a real NATS server.
    "| Right | Subject | What for |",
    "| --- | --- | --- |",
    "| Publish | `broam.>` | The events. |",
    "| Publish | `$JS.API.INFO` | To see that JetStream is on. |",
    "| Publish | `$JS.API.STREAM.INFO.BROAM` | To see that the stream is there. |",
    "| Publish | `$JS.API.STREAM.CREATE.BROAM` | To create the stream. Not needed when you make the stream yourself. |",
    "| Subscribe | `_INBOX.>` | The server's answers. |",
    "",
    "With [nsc](https://docs.nats.io/using-nats/nats-tools/nsc), for example, this makes the user and writes the `.creds` file that `nats.credentials` reads:",
    "",
    "```sh",
    "nsc add user broam \\",
    "  --allow-pub 'broam.>,$JS.API.INFO,$JS.API.STREAM.INFO.BROAM,$JS.API.STREAM.CREATE.BROAM' \\",
    "  --allow-sub '_INBOX.>'",
    "nsc generate creds --name broam > broam.creds",
    "```",
    "",
    "Broam creates the stream `BROAM` only when there is none, and never changes one that is there. So you can make it yourself before Broam starts, with limits of your own. It has to have that name and take the subjects `broam.>`. This one keeps events for 30 days:",
    "",
    "```sh",
    "nats stream add BROAM --subjects 'broam.>' --max-age 30d --defaults",
    "```",
    "",
    "## Workspace hook (`broam-hook`)",
    "",
    cell(hook.description),
    "",
    "### Top-level sections",
    "",
    renderSectionOverview(hook),
    "",
    "### Hook settings",
    "",
    renderTable(hookRows),
    "",
    "## Secret sources",
    "",
    `${cell(service.$defs.Secret.description)} ${cell(service.$defs.OwnSecret.description)} Never pass a secret literal on a command line or type one where shell history records it; prefer \`file\` or \`vault\`, and write secret files directly from OpenBao or silently with \`stty -echo\` and \`read -r\`.`,
    "",
    renderSecretSources(service),
    "",
    "## OpenBao sign-in modes",
    "",
    cell(service.$defs.VaultServer.properties.auth.description),
    "",
    renderVaultModes(service),
    "",
  ].join("\n");
}

/** What a tool takes, and what each entry of a list in it takes. */
function inputRows({ properties = {}, required = [] }, before = "") {
  return Object.entries(properties).flatMap(([name, part]) => [
    `| \`${before}${name}\` | ${cell(formatType(part, {}))} | ${"default" in part ? `\`${JSON.stringify(part.default)}\`` : "—"} | ${required.includes(name) ? "Yes" : "No"} | ${cell(part.description)} |`,
    ...(part.items?.properties === undefined ? [] : inputRows(part.items, `${before}${name}[].`)),
    ...(part.properties === undefined ? [] : inputRows(part, `${before}${name}.`)),
  ]);
}

/** The tools, for people who want to know what their agents can do with them. */
function buildToolsMarkdown({ $defs: tools }) {
  return [
    "---",
    "title: Tools for coding agents",
    "product: broam",
    "---",
    "",
    "<!-- Generated by scripts/generate-docs.mjs from docs/specifications/agent-tools.schema.v1.json. Do not edit by hand; update the definition and run `task generate`. -->",
    "",
    "# Tools for coding agents",
    "",
    "In a workspace that has joined, Claude Code, Codex and Antigravity can ask Broam themselves: what their budget has left, how each provider stands, and whether work that they want to hand to another thread may begin. They can put changes of budgets before you, and the agent that runs an epic can say what it needs and that it is done. `broam-hook setup` adds the tools to T3 Code, and T3 Code gives them to every thread. An agent finds out what they do by itself, so you do not have to tell it.",
    "",
    "**See them or take them away.** In T3 Code, open **Settings → Tools**. The server is called `broam`. **Remove** takes it away until `setup` runs again. To keep the tools away, ask an agent to switch that server off in T3 Code. It stays off, also when `setup` runs again, until you press **Turn on** beside it. Budgets hold threads with or without the tools.",
    "",
    "**When a thread gets them.** A new thread has them from its first turn. An open thread of Claude Code or Codex gets them at its next turn, and an open thread of Antigravity does not.",
    "",
    "**What you are asked.** A thread with full access uses them without asking. In a supervised thread, Claude Code and Antigravity ask you before each call, as for any tool, and Codex before `close_epic`.",
    "",
    "No tool changes a share or a limit by itself. What an agent proposes waits until you apply it, and an epic closes only when you let its thread do that, or apply the closure. None shows the workspace's token. When Broam does not answer, each tool says so and tells the agent to go on.",
    "",
    "Each description below is what an agent reads, so \"you\" is the agent there.",
    "",
    ...Object.entries(tools).flatMap(([name, { description, "x-examples": [{ arguments: given, text }], ...input }]) => {
      const rows = inputRows(input);
      const takes = rows.length === 0 ? ["It takes nothing.", ""] : ["| Input | Type | Default | Required | Description |", "| --- | --- | --- | --- | --- |", ...rows, ""];
      return [`## ${name}`, "", description, "", ...takes, `With \`${JSON.stringify(given)}\` it can answer:`, "", "```text", text, "```", ""];
    }),
  ].join("\n");
}

export function generate() {
  const service = serviceConfiguration();
  const hook = hookConfiguration();
  return {
    ...Object.fromEntries(PUBLISHED.map((path) => [path.replace("docs/specifications/", "docs/user/definitions/"), read(path)])),
    [CONFIG_DOC]: buildConfigMarkdown(service, hook),
    [TOOLS_DOC]: buildToolsMarkdown(agentTools()),
  };
}

function current(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

if (import.meta.main) {
  for (const [name, content] of Object.entries(generate())) {
    const path = join(ROOT, name);
    if (process.argv.includes("--check")) {
      if (current(path) === content) continue;
      console.error(`${name} differs from its definition. Run \`task generate\` and commit it.`);
      process.exitCode = 1;
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
}
