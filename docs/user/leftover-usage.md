---
title: Use what the week would leave over
product: broam
---

# Use what the week would leave over

What a provider's week has left at the reset is gone. The **Budget** page says at the top of each provider's column how much that would be, as in **73% would go unused**. Budgets already lend each other what they are not on course to use, and this is what would be left after that.

## Mark work as ready

Ready work goes on past its budget when a provider is on course to leave more than two percent of its week above the reserve.

1. Under **Ready work**, press **Add work**.
2. Choose a budget, a planned epic, or a workflow. The list has the workflows that have asked Broam for a start before, each with its environment.
3. Press **Add**.

Broam gives the first in the list up to 2% of the provider's week, then the next one, until nothing would be left over. When one has used its part and there is still room, it gets another. The arrows change the order, and the cross takes work out of it.

While an expected reset is up to two hours late, Broam can start giving out what is left even when it is less than 2%.

What the work uses counts in its own budget and never comes out of the reserve. A limit by type of work holds it all the same, and so do the provider's shorter limits. Nothing is given while the page says **Not enough data**.

### What begins the work

- **Threads of a marked budget that are held or running** go on by themselves. Nothing else is needed.
- **New work** has to be started by something of yours. Broam starts no thread itself: it announces the work over NATS, as the event `broam.ready.released`, and a workflow in one of your environments has to listen for that, ask Broam for the start and begin it. Broam brings no such workflow. [Start work from a workflow](start-work-from-a-workflow.md) says how to write one. For the announcements, set `nats` in [Broam's configuration](configuration.md#service-settings).

A workflow leaves the list when its work is done. A budget stays until you take it out, and an epic also until it is finished.

### Why it does not start

The line below the work says where it stands. Without a line, it waits because nothing would be left over, or because others come first.

| Text | What to do |
| --- | --- |
| **Next** | Nothing. It gets the next part. |
| **Given 2% of Antigravity's Gemini models at 09:07** | Nothing. It may begin, and has not yet. |
| **Running. Given 2% of Antigravity's Gemini models at 09:07, 0% used** | Nothing. |
| **No environment began it at 09:07. Next try after 10:07** | Look at the workflow that should have begun it. Under the provider the page says **Ready work not begun**. |
| **Waits for NATS, which is not set up** | Set `nats` in Broam's configuration. |
| **Waits for NATS since Mon 05:00** | Check that Broam can reach the NATS server. |
| **Last seen on garden, which can’t be reached, so it starts nowhere else** | Bring that environment back. If it is gone for good, press **Show** and remove it, or take the work out of the list. |

## When a provider announces an early reset

An expected reset tells Broam how much time is left to use the week. Budgets may lend more and ready work may start sooner. A held thread can show the expected time as an estimate. The announcement alone never starts a new week. Lending leaves the reserve in place. If the reset never comes, a budget that lent can still draw on the reserve for the part of its share it needs back.

If the reset is late, Broam allows two hours for it to come. During that time the forecast allows for no further growth. After two hours Broam plans toward the provider's usual reset again. A reading must show that the same week is still in use before Broam calls the reset missed. If Broam cannot read the provider, the outcome is unknown. Whenever a reading shows the new week, even days late, the entry goes.

## Expect an announced reset

A provider sometimes announces a reset for everybody. What is left at that time is lost, so tell Broam when it comes:

1. Open the provider's column and press **Expect a reset**.
2. Choose the day, and enter the **Time**. For Claude, choose under **Refills** whether the whole week or only Fable resets, and for Antigravity which of its two allowances, or **Both**.
3. Press **Save**.

Until then Broam plans toward that time: budgets lend more, and ready work starts before it. Shares and the reserve stay as they are. The column says **Reset expected today 18:00**. Press that to change the time or to **Remove** it.

When no reading shows the reset two hours after its time, it stands under **Notifications**, and everything goes by the week's own reset again. Press **Set a new time** or **Remove** there.

## Record a promotion

When a provider raises its limit for some days, Broam notices from its readings, and shares and forecasts follow. It cannot know when the promotion ends. Tell it, so that the forecast expects the drop:

1. Press **Add promotion** at the top of the provider's column.
2. Choose how much the limit is raised: **1.5× limit**, **2× limit** or **3× limit**.
3. Set the last day of the promotion, and press **Save**.

The column then says **2× until 19 January**. Press that to change it or to **Remove** it. The date changes the forecast only when the promotion ends before the reset Broam is planning toward. No share changes.

## Claim a reset in time

Some providers grant a reset that starts only when you claim it, usually before a date. **Resets to claim** lists them by what they refill, with their expiry, such as **2 Fable resets** and **Expires 19 March**. **Limit unknown** means that Broam can't say what a reset refills. With a Xolotl before 0.9.6 that is so for every reset.

At the top of the page Broam says when to claim one:

| Text | Why |
| --- | --- |
| **Claim a Fable reset now.** Claude Fable is down to its reserve. | A limit that the reset refills has nothing left but its reserve. An earlier claim would have thrown away what was still left. |
| **Claim a Claude reset by Mon 00:00.** It expires then. | The reset is gone within a day. |

A forecast alone never asks for a claim. A reset with **Limit unknown** is due only before it expires, because claiming it may not help a week that runs out. Look at the provider's own page to see what it is for.

While Broam expects an announced reset, including the two hours it allows for a delay, it leaves the limits that reset would refill out of its advice. If the announcement covers every weekly limit a claim could refill, Broam also leaves out the reminder about its expiry.

Claim it with the provider itself. Broam never does that, because a claim cannot be taken back. What follows depends on what the reset refills:

| Reset | After the claim |
| --- | --- |
| The whole week, such as **Claude reset** | The provider's week begins anew, and every budget counts from zero on it. |
| One model's limit, such as **Fable reset** | Fable's own week begins anew. Claude also gives back what Fable used of its whole week. Broam takes that for a new week, so all budgets start from zero on Claude. |
| A shorter limit, such as **Claude 5-hour reset** | That limit is free again. No budget changes. |
