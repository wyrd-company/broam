---
broam: minor
---

**Join a workspace with one command:** `npx @wyrd-company/broam-hook setup <Broam's address>`.

- **What it changes on the machine.** It pairs the workspace's T3 Code server with Broam, copies one hook file, and enters it in the settings of Claude Code, Codex and Antigravity. With administrator rights that is once for the whole machine for Claude Code and Codex, and with `--user` in your own folders alone. It writes Broam's address and the workspace's token into `~/.config/broam/hook.yml`, which only you can read. Your other hooks stay as they are.
- **Tools for your agents.** It also adds a server named `broam` under **Settings → Tools** in T3 Code. With it, an agent sees what its budget has left, asks whether work that it wants to hand to another thread may begin, sends an estimate for its epic, and says when the epic is finished. [Tools for coding agents](https://github.com/wyrd-company/broam/blob/0.1.0/docs/user/agent-tools.md) lists them, and says how to switch them off.
- **Codex can ask you to approve the hook.** Until you do, Codex skips the hook and its threads are not held at the start of a turn. Start `codex` in the workspace and choose **Review hooks**, or type `/hooks`.
- **Leaving.** `npx @wyrd-company/broam-hook remove` takes out the hook, the tools and the token. When `setup` had a certificate file, the line `ca-file` stays in `hook.yml` and does nothing. Then press **Remove** beside the workspace on the Budget page.
