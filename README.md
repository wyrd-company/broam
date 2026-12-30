<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="brand/broam-logo-dark.svg"><img src="brand/broam-logo.svg" alt="Broam" height="200"></picture></p>

# Broam

Subscription usage management system that works with T3 Code.

Divide each AI provider's week between your products, epics and types of work, and let gates keep the work inside its budget.

## Features

- See each provider's use, its reset and where the week will end.
- Give products and epics a share of each provider's week, and cap a type of work across all of them.
- Hold workflows, epics and conversations at a closed gate, and let them continue when it opens.
- Override a closed gate for one thread, by the amount you choose.
- Start work you marked as ready when a provider would otherwise reset with usage left over.

## Packages

- [`packages/broam-hook`](packages/broam-hook/README.md) (`@wyrd-company/broam-hook`) — coding-agent hook and workspace setup command.
- [`packages/kiroshi-plugin-broam`](packages/kiroshi-plugin-broam/README.md) (`@wyrd-company/kiroshi-plugin-broam`) — Kiroshi plugin (`wyrd.broam`) that adds the Budget page, thread details card, and thread list fields in T3 Code Desktop.

## Documentation

- [Set up Broam](docs/user/setup.md) — deploy Broam, add its Kiroshi plugin, join a T3 Code workspace, create your first budget, and troubleshoot common issues.
- [Configuration reference](docs/user/configuration.md) — every setting, environment variable, CLI flag, secret source, and downloadable schema for `broam serve` and `broam-hook`.

The [release notes](https://github.com/wyrd-company/broam/releases) say what each version brings. Broam's [concept](docs/concepts/broam.yml) says what it does, and its [technical design](docs/technical-designs/architecture.yml) says how it is built.

## Credits

- [T3 Code](https://github.com/pingdotgg/t3code), whose threads Broam budgets.
- [Xolotl](https://github.com/wyrd-company/xolotl), the gateway that measures and refuses requests.
- [Kiroshi](https://github.com/wyrd-company/kiroshi), which adds Broam's pages to T3 Code.
