<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="brand/broam-logo-dark.svg"><img src="brand/broam-logo.svg" alt="Broam" height="200"></picture></p>

# Broam

Subscription usage management system that works with T3 Code.

Divide each AI provider's week between your products, epics and types of work, and let gates keep the work inside its budget.

## Features

- See each provider's use, its reset and where the week will end.
- Give products, epics and types of work a share of each provider's week, and let budgets lend what they leave.
- Hold workflows, epics and conversations at a closed gate, and let them continue when it opens.
- Override a closed gate for one thread, by the amount you choose.
- Start work you marked as ready when a provider would otherwise reset with usage left over.

## Packages

- [`packages/broam-hook`](packages/broam-hook/README.md) (`@wyrd-company/broam-hook`) — coding-agent hook and workspace setup command.
- [`packages/kiroshi-plugin-broam`](packages/kiroshi-plugin-broam/README.md) (`@wyrd-company/kiroshi-plugin-broam`) — Kiroshi plugin (`wyrd.broam`) that adds Broam's four pages, a row in the thread details, and thread list fields in T3 Code Desktop.

## Documentation

- [Set up Broam](docs/user/setup.md) — deploy Broam, add its Kiroshi plugin, join a T3 Code workspace, create your first budget, and troubleshoot common issues.
- [Divide the week](docs/user/divide-the-week.md) — add budgets, change shares, give one provider another share, budget a type of work, and undo a change.
- [Continue a held thread](docs/user/held-threads.md) — see why a thread waits, and go on with another provider or an override.
- [Use what the week would leave over](docs/user/leftover-usage.md) — mark work as ready, tell Broam about an announced reset or a promotion, and claim a reset in time.
- [Act on a notification](docs/user/notifications.md) — what needs a person, and what to do about each.
- [Look after your environments](docs/user/measure-only.md) — repair an agent that isn't held, only measure an environment, and disconnect one.
- [Look back at finished weeks](docs/user/reporting.md) — see which share was too small or too large, and who used what.
- [Update from Broam 0.1](docs/user/update-from-0-1.md) — copy the state first, update the service and the plugin together, and replace limits by type of work.
- [What the Budgets page shows](docs/user/budget-page.md) — every figure and word on the page, and how budgets lend.
- [How projects and epics share the week](docs/user/projects-and-epics.md) — an epic's budget inside its project's, and what happens when the epic is finished.
- [Start work from a workflow](docs/user/start-work-from-a-workflow.md) — ask Broam before a workflow of your own starts a thread, listen to its events, and begin ready work.
- [Configuration reference](docs/user/configuration.md) — every setting, environment variable, CLI flag, secret source, and downloadable schema for `broam serve` and `broam-hook`.
- [Tools for coding agents](docs/user/agent-tools.md) — what Claude Code, Codex and Antigravity can ask Broam themselves.

The [release notes](https://github.com/wyrd-company/broam/releases) say what each version brings. Broam's [concept](docs/concepts/broam.yml) says what it does, and its [technical design](docs/technical-designs/architecture.yml) says how it is built.

## Credits

- [T3 Code](https://github.com/pingdotgg/t3code), whose threads Broam budgets.
- [Xolotl](https://github.com/wyrd-company/xolotl), the gateway that measures and refuses requests.
- [Kiroshi](https://github.com/wyrd-company/kiroshi), which adds Broam's pages to T3 Code.
