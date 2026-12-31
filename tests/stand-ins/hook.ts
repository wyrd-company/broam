// The hook command as a coding agent starts it, on a machine whose file for everyone is `etc/broam/hook.yml` below the home folder.
import { homedir } from "node:os";
import { join } from "node:path";

import { HOOK } from "../../src/configuration/hook.ts";

Object.assign(HOOK, { file: join(homedir(), "etc/broam/hook.yml") });
await import("../../src/hook/main.ts");
