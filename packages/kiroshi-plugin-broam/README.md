# Broam for Kiroshi

Kiroshi plugin that shows and divides each AI provider's weekly allowance in T3 Code through [Broam](https://github.com/wyrd-company/broam), and groups and filters the thread list by budget and type of work.

## What it adds to T3 Code

- **Budget page.** Opened from Broam's icon, a gem in a ring of seven segments, in T3 Code's sidebar icon row. Shows each provider's weekly pool, even pace, forecast, short limits and reserve, lets people divide the week by dragging edges or typing numbers, previews what each change opens or closes before saving, manages budgets and what they cover (environments, projects and thread groups), sets limits by type of work, toggles whether a budget lends unused share, lists held threads (including what each says it needs once asked), overrides and joined environments, and offers Undo while Broam allows it.
- **What the week leaves over,** on the same page. A person marks a budget's work or a workflow as ready, puts it in order and sees why some of it does not start, records that a provider raised a limit until a date, sees at the top when to claim a reset that a provider holds, and sees what an epic needs to finish beside its share and where it is on course to be this week.
- **Reporting,** the fourth page. Shows six finished weeks of each provider by budget, type of work and person: what was used, borrowed, lent, granted as extra usage and left to expire.
- **A row in the thread details.** Says the thread's budget and what that has used of its share this week, or until when the thread waits. A press opens it to the reasons, what the budget and the thread used on each weekly limit, the type of work and **Change budget**. While the choices above the message box do not show them, it also has the ways on for a thread that waits: continue with another provider (naming the model before pressing), ask what the agent needs, or grant an override, which can be withdrawn here. A thread without a budget has no row, unless it waits.
- **Check before a message is sent.** When a message would be held, it stays in the message box with the reasons, the time it reopens, and the choices: continue with another provider (naming the model), override with an amount, ask what the agent needs, or send it and wait. A new thread's first message can be overridden the same way. A message for a running turn goes at once, and the reasons and amounts stay beside it. A held thread shows the same choices in place of T3 Code's own notice, and **Wait** folds them away. A thread that only waits for another automated run has no choices there, because a message of yours goes at once. Its row says **Held for another run**. The plugin never reads the message, and when Broam does not answer within two seconds the message goes.
- **Set budget in a thread's menu,** which a right click in the thread list opens. A thread without a budget gets one there.
- **Thread list fields.** Adds **Budget** (its name on the row of each thread that has one, plus grouping and filtering in T3 Code's filter menu, where it has the same icon) and **Type of work** (grouping and filtering).

The backend runs on the Kiroshi Controller only and forwards each action to Broam over one signed connection (`wyrd.broam.service`), holding no budget rules of its own.

## Prerequisites

- [Kiroshi](https://github.com/wyrd-company/kiroshi) 0.7.0 or later (frontend contract 1.4 and backend contract 1.6).
- A running [Broam](https://github.com/wyrd-company/broam) service configured with your Kiroshi Controller's address.

## Install and connect

As a Kiroshi service owner:

1. Add `@wyrd-company/kiroshi-plugin-broam` in Kiroshi (from npm, or from your GitHub Packages organization source when testing a preview), and let it run on the Controller. Adding it accepts what it uses for everyone: calls to Broam, and holding a message back before it is sent, without seeing its text.
2. Open the plugin's page in **Settings → Plugins** and enter Broam's base address for the **Broam** connection. No credential is required because Kiroshi signs each call with its service signing key.

When you make it optional, each person turns it on in **Settings → Plugins**. **Where it shows** there turns off single places. Agents get Broam's tools from Broam itself, so the plugin has none.

## Develop

- `task plugin:build` regenerates `src/frontend.mjs` from the modular sources under `src/frontend/`.
- `task plugin:lint` checks that `src/frontend.mjs` matches the source modules.
- `packages/kiroshi-plugin-broam/test/kiroshi-contracts.mjs` loads Kiroshi's contract packages, which hold the manifest and the contributions to Kiroshi's own rules. They are not on npm, so the root `package.json` takes them from a commit of Kiroshi's repository.
- `task plugin:test` runs the backend, thread field, component, and Chromium browser tests.
