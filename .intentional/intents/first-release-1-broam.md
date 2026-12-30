---
broam: minor
---

**Divide each AI provider's week between your projects, epics and types of work.** Broam reads what Claude, Codex and Antigravity threads in T3 Code use, and holds work back when its budget is used up.

- **Budgets.** A budget is a share of every provider's week. It goes on with what the others are not on course to use, unless you say that one keeps its share. A limit holds one type of work back across all budgets.
- **Holding.** A budget that closes stops nothing that runs. The next turn of its threads waits, and so does automated work that asks Broam before it begins. Both go on by themselves when the budget opens again, and a person can let one thread go on sooner, by an amount they choose. When Broam is down, it holds nothing back any more after 15 seconds.
- **What you need.** Xolotl 0.9.5 or later, Kiroshi 0.6.0 or later, and T3 Code. Broam was tested with T3 Code 0.1.18. The machine for Broam needs Docker, and each workspace needs Node.js 26.14.0 or later.
- **One version for all three parts.** The image `ghcr.io/wyrd-company/broam`, the hook `@wyrd-company/broam-hook` and the plugin `@wyrd-company/kiroshi-plugin-broam` are released together. Install the same version of each, and update them together.
- **Clocks.** Keep the clocks of all these machines in step. When those of Kiroshi and Broam differ by more than a minute, Broam refuses what the Budget page asks. When a workspace's clock is some seconds behind, a held thread there can wait until a person continues it.

[Set up Broam](https://github.com/wyrd-company/broam/blob/0.1.0/docs/user/setup.md) leads from the first key to the first budget.
