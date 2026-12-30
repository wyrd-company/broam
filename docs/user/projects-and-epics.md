---
title: How projects and epics share the week
description: How an epic's budget sits inside its project's, what happens to its share when the epic is finished, and what an agent can and cannot change.
product: broam
---

# How projects and epics share the week

Broam divides each provider's week between budgets. Most budgets belong to a project, such as Storefront. A project can hold epics, such as Checkout, and each epic can have a budget of its own. Both are a share of every week, and both start again at each reset. They differ in one thing: a project goes on, and an epic ends.

## An epic's share is part of its project's

An epic takes its share out of its project, never out of the rest of the week. Say Storefront has 50% and its epic Checkout has 30%:

| Budget | Share of the week |
| --- | --- |
| Storefront, with its epics | 50% |
| Checkout, inside Storefront | 30% |
| Everything else in Storefront | 20% |

Checkout can use 30%, and all other work on Storefront 20%. Changing Checkout's share moves the line between those two and leaves every other budget as it is. A project's share can never be smaller than what its epics have.

An epic whose project has no budget takes its share from Unassigned.

An epic does not need a budget. Without one, its work counts for its project. When the agent that plans an epic sends an estimate, the Budget page lists it as planned and offers the share that it asks for. You decide whether it gets one.

## What happens when an epic is finished

The agent that runs an epic tells Broam when all of its work is done. You can do the same with **Finish epic**, in the epic's row on the Budget page. Then:

- **The share goes back at once** to the project, or to Unassigned when the project has no budget. In the example, Storefront has all of its 50% to itself again.
- **What the epic used stays on record,** and counts for the project from then on.
- **Nothing is stopped.** Threads of the epic that are still working finish what they do, and what they use counts for the project. A thread that was waiting for the epic's budget is checked against the project's, and goes on if there is room.
- **The epic's estimate and its place in the ready work end.**

Broam never finishes an epic by itself, not even when all of its tasks are done, because work often follows the last task.

An epic often ends at night. When an agent finished one, the top of the Budget page says so, with how much went back and where. The line stays until you choose **Dismiss**, or until about the end of the following week.

**Undo** gives the epic its share, its estimate and its ready mark back. From then on its agent can no longer finish it: it stays open until you finish it, or give it a budget again. If the share has gone to something else in the meantime, Broam says so, and you can give the epic a new one.

Work that somebody starts later in the name of a finished epic counts for the project. The epic opens again when you undo its end, give it a budget or mark it as ready work. It also opens again when an agent sends a new estimate for it, which lists it as planned.

## What an agent can and cannot change

Saying that its own epic is finished is all that an agent can change about your budgets. It cannot finish a project or an epic that its environment has not worked on. It cannot choose where the share goes, change any share or limit, create a budget, or undo what you did.

If you have changed something on the Budget page and not saved it when an agent finishes an epic, your save is refused once. The page keeps what you typed and shows it on the week as it is now, so that you can look at it and save again.
