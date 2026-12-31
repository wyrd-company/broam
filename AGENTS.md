# Broam

Broam budgets AI provider subscription usage for agent work in T3 Code. It is one service that divides each provider's week between owners and types of work, and opens and closes gates that decide whether work may start or continue. Xolotl measures requests and refuses a blocked conversation's, a hook in each coding agent asks before a turn begins, and a Kiroshi plugin is its screen.

## Why this exists

- Subscription usage is limited, shared by every workspace, and spent without anyone deciding what it is for.
- Nobody can see which product, epic or type of work used it, or hold any of it back, and some of it expires unused.

## Outcomes

- A limit applies to everyone, including the people who set it. Going past one is a deliberate act with a name on it.
- Gates decide, not people. Nothing asks for approval while work is running.
- A gate never cuts off a turn halfway.
- Every measured request counts once, in exactly one budget.
- A missing reading is shown as unknown, never as zero.
- While Broam is down, nothing new is refused. What it left behind ends within 15 seconds.

## Glossary

- [Budget](docs/terms/budget.yml): what an owner or a type of work may use of every weekly pool.
- [Expected reset](docs/terms/expected-reset.yml): a reset that a provider announced and a person entered.
- [Finished epic](docs/terms/finished-epic.yml): an epic that somebody said is done, whose share is back with its product.
- [Gate](docs/terms/gate.yml): the decision whether a budget's work may start or continue on a pool.
- [Held reset](docs/terms/held-reset.yml): a granted reset that starts only when someone claims it.
- [Hold](docs/terms/hold.yml): a mark in the gateway that refuses a blocked conversation's requests.
- [Interval](docs/terms/interval.yml): five minutes of measured usage, added up once they are over.
- [Line](docs/terms/line.yml): where a budget's use would be by now at an even pace.
- [Loan](docs/terms/loan.yml): what a budget uses beyond its share because others leave it.
- [Old limit](docs/terms/old-limit.yml): a limit on one work type across every owner, from Broam 0.1.
- [Operator](docs/terms/operator.yml): a person who works through agents and is accountable for them.
- [Override](docs/terms/override.yml): a person's recorded act that lets one thread continue past a closed gate.
- [Owner](docs/terms/owner.yml): the product or epic that a thread's usage is for.
- [Period](docs/terms/period.yml): the time from one reset of a pool to the next.
- [Pool](docs/terms/pool.yml): one limit of one provider subscription.
- [Ready work](docs/terms/ready-work.yml): work marked to start when usage would be left over.
- [Reservation](docs/terms/reservation.yml): usage held for work from the moment it is admitted.
- [Reserve](docs/terms/reserve.yml): the last part of a pool, kept back for overrides and for budgets that lent.
- [Share](docs/terms/share.yml): a budget's percentage of every weekly pool.
- [Thread](docs/terms/thread.yml): one conversation with a coding agent in T3 Code.
- [Turn](docs/terms/turn.yml): what a coding agent does from one prompt until it stops.
- [Unassigned](docs/terms/unassigned.yml): the budget that holds whatever no other budget has a share of.
- [Work](docs/terms/work.yml): a request's tokens at list price, used only to compare requests.
- [Work type](docs/terms/work-type.yml): the kind of work a thread does, whatever its owner.
- [Workspace](docs/terms/workspace.yml): one T3 Code server with the coding agents beside it.

## Orient

- Checks: `task check`. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.
- `docs/technical-designs/architecture.yml` is the module map. Put code where it says. Beside it stand the designs for [budgets by type of work](docs/technical-designs/budgets-by-type-of-work.yml), [expected resets](docs/technical-designs/expected-resets.yml) and the [four pages](docs/technical-designs/four-pages.yml).
- `packages/broam-hook` holds `@wyrd-company/broam-hook`, and `packages/kiroshi-plugin-broam` holds the Kiroshi plugin `@wyrd-company/kiroshi-plugin-broam` (`wyrd.broam`), whose actions and test stand-ins are checked against `docs/specifications/http-api.openapi.yml`.

## Thar be Dragons

- This repository is public. Keep internal hostnames, workspace names, account details and anyone's real usage figures out of documentation, tests, fixtures and configuration.
