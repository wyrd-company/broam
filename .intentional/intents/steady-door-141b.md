---
broam: patch
---

**An update of the hook leaves open threads alone.** Each update changed Broam's entry in T3 Code's list of tools. T3 Code then refused every message to a Claude thread that had work in the background, and Broam's tools failed in open Codex and Antigravity threads. The entry now stays the same.

- **Once more, with this update.** It replaces the entry a last time. `setup` names the Claude threads with work in the background. Let that work end, then send the message again. See [Threads that are open when you join](https://wyrd.foo/docs/broam/setup#threads-that-are-open-when-you-join).
- **For scripts.** `setup` and `remove` end with exit code 3 when T3 Code did not take the tools or let go of them, so that a script can run them again. `--key-file '*=<path>'` gives one key to every agent. A copy of `dist/cli.mjs` can run `remove` after the package is gone.
- **Leaving.** `remove` takes out the `ca-file` that `setup` wrote. One written by 0.1.0 or 0.1.1 stays, and does nothing.
