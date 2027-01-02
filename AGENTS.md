# Broam

Broam budgets AI provider subscription usage for agent work in T3 Code. It combines independent provider subscriptions into one rolling seven-day capacity pool divided across ongoing budgets and standalone epics, exposes live provider pacing so agents pick models directly, and opens and closes gates that decide whether work may start or continue. Xolotl measures requests and refuses a blocked conversation's, a hook in each coding agent asks before a turn begins, and a Kiroshi desktop plugin plus a standalone mobile-first web interface are its screens.

## Why this exists

- Subscription usage is limited, shared by every workspace, and spent without anyone deciding what it is for.
- Nobody can see which initiative, ongoing operation or person used it, or hold any of it back, and some of it expires unused.

## Outcomes

- A limit applies to everyone, including the people who set it. Going past one is a deliberate act with a name on it.
- Gates decide, not people. Nothing asks for approval while work is running.
- A gate never cuts off a turn halfway.
- Every measured request counts once, in exactly one budget.
- A missing reading is shown as unknown, never as zero.
- While Broam is down, nothing new is refused. What it left behind ends within 15 seconds.

## Glossary

- [Budget](docs/terms/budget.yml): a named allocation with a permanent ID and a share of combined rolling capacity, ongoing or epic.
- [Change set](docs/terms/change-set.yml): a staged bundle of budget, attribution, work-type or reservation changes previewed and applied atomically.
- [Epic](docs/terms/epic.yml): a standalone budget for a finite initiative with outcomes, GitHub link, thread group and effort yardstick.
- [Expected reset](docs/terms/expected-reset.yml): a reset that a provider announced and a person entered.
- [Finished epic](docs/terms/finished-epic.yml): a closed epic whose share is freed and whose history stays on record, reversible at any time.
- [Gate](docs/terms/gate.yml): the decision whether a budget's work may start or continue on combined rolling capacity, paired with provider-local guards.
- [Held reset](docs/terms/held-reset.yml): a granted reset that starts only when someone claims it.
- [Hold](docs/terms/hold.yml): a mark in the gateway that refuses a blocked conversation's requests.
- [Interval](docs/terms/interval.yml): five minutes of measured usage, added up once they are over.
- [Line](docs/terms/line.yml): where a provider pool's use would be by now at an even pace.
- [Loan](docs/terms/loan.yml): what a budget uses beyond its rolling share because other budgets lend spare capacity.
- [Old limit](docs/terms/old-limit.yml): a limit on one work type across every owner, from Broam 0.1, that holds until an operator ends it.
- [Operator](docs/terms/operator.yml): a person who works through agents and is accountable for them.
- [Override](docs/terms/override.yml): a person's recorded act that lets one thread continue past a closed gate.
- [Owner](docs/terms/owner.yml): the budget or epic ID that a thread's usage is attributed to.
- [Period](docs/terms/period.yml): the time from one reset of a pool to the next.
- [Pool](docs/terms/pool.yml): one limit of one provider subscription.
- [Provider pacing](docs/terms/provider-pacing.yml): live supply state and surplus or scarcity urgency of each provider pool.
- [Ready work](docs/terms/ready-work.yml): work marked to start when usage would be left over.
- [Reservation](docs/terms/reservation.yml): usage held for work from the moment it is admitted.
- [Reserve](docs/terms/reserve.yml): the last part of combined capacity and each provider pool, kept back for overrides and returning lenders.
- [Share](docs/terms/share.yml): a budget's percentage of combined rolling seven-day capacity.
- [Sub-slice](docs/terms/sub-slice.yml): a nested intersection cap inside an ongoing budget.
- [Thread](docs/terms/thread.yml): one conversation with a coding agent in T3 Code.
- [Time reservation](docs/terms/time-reservation.yml): a scheduled recurring or one-off window reserving a percentage of a provider's shorter limit.
- [Turn](docs/terms/turn.yml): what a coding agent does from one prompt until it stops.
- [Unassigned](docs/terms/unassigned.yml): the budget that holds whatever no other budget has a share of.
- [Work](docs/terms/work.yml): a request's tokens at list price, used to compare requests and measure combined capacity.
- [Work type](docs/terms/work-type.yml): an operator-managed category of recurring work, separate from reporting steps.
- [Workspace](docs/terms/workspace.yml): one T3 Code server with the coding agents beside it.

## Orient

- Checks: `task check`. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.
- `docs/technical-designs/architecture.yml` is the runtime and module map. Beside it stand the designs for [combined capacity and pacing](docs/technical-designs/combined-capacity-and-pacing.yml), [unified budgets and attribution](docs/technical-designs/unified-budgets-and-attribution.yml), [short-window reservations](docs/technical-designs/short-window-reservations.yml), [standalone mobile UI](docs/technical-designs/standalone-mobile-ui.yml), [expected resets](docs/technical-designs/expected-resets.yml) and the [four pages](docs/technical-designs/four-pages.yml).
- `packages/broam-hook` holds `@wyrd-company/broam-hook`, and `packages/kiroshi-plugin-broam` holds the Kiroshi plugin `@wyrd-company/kiroshi-plugin-broam` (`wyrd.broam`), whose actions and test stand-ins are checked against the HTTP API that they speak.
- `docs/specifications/` defines the interfaces of 0.3. The code that has not moved to them imports those of 0.2 from `src/interface/v0-2/`, and new code never does.

## Thar be Dragons

- This repository is public. Keep internal hostnames, workspace names, account details and anyone's real usage figures out of documentation, tests, fixtures and configuration.
