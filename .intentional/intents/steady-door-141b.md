---
broam: patch
---

**An update of the hook leaves open threads alone.** Each update changed Broam's entry in T3 Code's list of tools. T3 Code then refused every message to a Claude thread that had work in the background, and Broam's tools failed in open Codex and Antigravity threads. The entry now stays the same.

- **Once more, with this update.** It replaces the entry a last time, and threads that are open then need your help:
  - **Claude threads with work in the background** take no messages until that work has ended. `setup` names them. Let the work end, then send the message again.
  - **Codex and Antigravity threads** go on, but Broam's tools fail in them. To get the tools back, open the thread when its agent has finished, press `Ctrl+K` (`⌘K` on a Mac), choose **Restart agent session**, and send your next message. The conversation is kept.

  See [Threads that are open when you join](https://wyrd.foo/docs/broam/setup#threads-that-are-open-when-you-join).
- **For scripts.** `setup` and `remove` end with exit code 3 when T3 Code did not take the tools or let go of them, so that a script can run them again. `--key-file '*=<path>'` gives one key to every agent. A copy of `dist/cli.mjs` can run `remove` after the package is gone.
- **Leaving.** `remove` takes out the `ca-file` that `setup` wrote. One written by 0.1.0 or 0.1.1 stays, and does nothing.
