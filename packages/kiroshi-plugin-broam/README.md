# Broam for Kiroshi

Kiroshi plugin that shows and divides each AI provider's weekly allowance in T3 Code through [Broam](https://github.com/wyrd-company/broam), and groups and filters the thread list by budget and type of work.

## What it adds to T3 Code

- **Budget page.** Opened from Broam's icon, a gem in a ring of seven segments, in T3 Code's sidebar icon row. Shows each provider's weekly pool, even pace, forecast, short limits and reserve, lets people divide the week by dragging edges or typing numbers, previews what each change opens or closes before saving, manages budgets and what they cover (environments, projects and thread groups), sets limits by type of work, toggles whether a budget lends unused share, lists held threads (including what each says it needs once asked), overrides, usage by person and joined environments, and offers Undo while Broam allows it.
- **What the week leaves over,** on the same page. A person marks a budget's work or a workflow as ready, puts it in order and sees why some of it does not start, records that a provider raised a limit until a date, sees at the top by when to claim a reset that a provider holds, and sees what an epic needs to finish beside its share and where it is on course to be this week.
- **Thread details.** Shown inside a thread's details card. Displays the thread's budget, type of work, and weekly usage with in-place label editing; shows why a thread is blocked or held and when it reopens, or that it waits for another automated run to end; and lets a person continue a held thread with another provider (naming the model before pressing), ask what the agent needs, or grant and withdraw overrides.
- **Check before a message is sent.** When a message would be held, it stays in the message box with the reasons, the time it reopens, and the choices: continue with another provider (naming the model), override with an amount, ask what the agent needs, or send it and wait. A new thread's first message can be overridden the same way. A message for a running turn goes at once, and the reasons and amounts stay beside it. A held thread shows the same choices in place of T3 Code's own notice, and **Wait** folds them away. A thread that only waits for another automated run has no choices there, because a message of yours goes at once. The plugin never reads the message, and when Broam does not answer within two seconds the message goes.
- **Thread list fields.** Adds **Budget** (shown on each thread row, plus grouping and filtering in T3 Code's filter menu, where it has the same icon) and **Type of work** (grouping and filtering).

The backend runs on the Kiroshi Controller only and forwards each action to Broam over one signed connection (`wyrd.broam.service`), holding no budget rules of its own.

## Prerequisites

- [Kiroshi](https://github.com/wyrd-company/kiroshi) 0.6.0 or later (frontend contract 1.3 and backend contract 1.5 for signed controller-only connections).
- A running [Broam](https://github.com/wyrd-company/broam) service configured with your Kiroshi Controller's address.

## Install and connect

As a Kiroshi service owner:

1. Add `@wyrd-company/kiroshi-plugin-broam` in Kiroshi (from npm, or from your GitHub Packages organization source when testing a preview), trust the version, and bind it to the Controller.
2. Open the plugin's page in **Settings → Plugins** and enter Broam's base address for the **Broam** connection. No credential is required because Kiroshi signs each call with its service signing key.

Each user turns the plugin on in **Settings → Plugins** and approves its required permission (`connection.call:wyrd.broam.service`). The check before a message is sent also needs the optional permission `message.check`; everything else works without it.

## Develop

- `task plugin:build` regenerates `src/frontend.mjs` from the modular sources under `src/frontend/`.
- `task plugin:lint` checks that `src/frontend.mjs` matches the source modules.
- `task plugin:test` runs the backend, thread field, component, and Chromium browser tests.
