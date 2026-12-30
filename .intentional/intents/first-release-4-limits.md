---
broam: minor
---

**Known limits of this version.**

- **Use outside your workspaces can be charged to your budgets.** Broam finds it when usage rises while no agent works, and then corrects the week. When the same account is used elsewhere mostly while your agents work, Broam can take that use for theirs, also in the weeks after, and [budgets can close early](https://github.com/wyrd-company/broam/issues/121). [Set up Broam](https://github.com/wyrd-company/broam/blob/0.1.0/docs/user/setup.md#5-make-your-first-budget) says how you can tell, and what to do.
- **An estimate can be a little too low.** While a provider can't be read, Broam estimates its use, and [can miss a few minutes of work](https://github.com/wyrd-company/broam/issues/122).
- **A provider can be shown as new until its first reset,** also one that you have used before. The Budget page then says **New** in the place of **Add promotion**, so [you can't record a promotion for it](https://github.com/wyrd-company/broam/issues/129) before that reset. Broam still finds a raised limit by itself, only later.
- **Turns take up to four seconds longer while Broam is stopped behind a reverse proxy.** The hook waits up to two seconds for an answer when a turn begins, and again when it ends.
