#!/usr/bin/env node
// Takes the recordings of the user guides, budget-for-a-type.gif and expect-a-reset.gif, on the same made-up week as the
// pictures of `capture-docs.mjs`. It needs Chromium and ffmpeg, and about a minute:
//
//   node scripts/record-docs.mjs --font ./inter.woff2
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { captureRecordings } from "./capture-pages.mjs";

const { values } = parseArgs({ strict: true, options: { font: { type: "string" }, out: { type: "string", default: "docs/user/assets" } } });
await captureRecordings(resolve(values.out), { font: values.font ?? null });
process.exit(0);
