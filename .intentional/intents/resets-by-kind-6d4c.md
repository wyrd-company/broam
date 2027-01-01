---
broam: patch
---

**A reset to claim says what it is for, and is offered only when it helps.** The Budget page told people to claim a Claude reset for Claude's week when the reset was for Fable alone, and it did so days ahead, from a forecast. Now it lists "2 Fable resets", and asks for a claim only when a limit that the reset refills is down to its reserve, or within a day of its expiry. This needs Xolotl 0.9.6. With an older one the page says "Limit unknown", and asks for a claim only before the reset expires. The event `broam.reset.due` follows the same rule, and has the new fields `name` and `refills`.

**Copy Broam's state directory before this update.** Stop Broam, copy `/data`, and then update. This release changes `broam.db`, and Broam 0.1.1 can't open it afterwards. [Updating Broam](https://wyrd.foo/docs/broam/setup#updating-broam) has the commands, also to go back.
