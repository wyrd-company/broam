---
title: Update from Broam 0.1
product: broam
---

# Update from Broam 0.1

This takes an installation of Broam 0.1 to 0.2. If you have never run 0.1, you need nothing here.

Shares, budgets, the reserve, held threads, overrides, ready work and promotions stay as they are, and work goes on meanwhile. Two things need you: a copy of Broam's state before the update, and a decision about each limit by type of work after it.

## 1. Copy the state first

The first start of Broam 0.2 converts Broam's files. Broam 0.1 refuses them from then on, so without a copy there is no way back.

On the machine that runs Broam, in the folder with your `compose.yml`, stop Broam and copy its state directory:

```sh
docker compose stop broam
(umask 077 && docker compose run --rm -T --no-deps --entrypoint tar broam -C /data -cf - . > broam-state-0.1.tar)
tar -tf broam-state-0.1.tar
```

The last command lists `broam.db` and `turns.db`. If it does not, do not go on. Keep the file private: it holds the sessions of your environments. While Broam is stopped, nothing is held and every turn goes ahead.

If `state-dir` in your configuration is a folder of your own, stop Broam and copy that folder in the place of this.

## 2. Update the service and the plugin together

Broam's pages and its service belong to one version. Until both are updated, the pages say which of the two is left. Threads are held and go on all the time.

1. Check that your Kiroshi Controller is `0.7.0` or later. If it is older, [update Kiroshi](https://wyrd.foo/docs/kiroshi/upgrade-and-rollback) first.
2. In `compose.yml`, change the version at the end of `image:` to the release of 0.2 that you move to. Then start it:

   ```sh
   docker compose pull broam
   docker compose up -d broam
   docker compose logs --no-log-prefix broam
   ```

   The log begins with the new version and has `✓ Kiroshi` and `✓ Xolotl`.
3. In your Kiroshi Controller's web interface, open **Plugins**, choose **Update to** with the version beside **Broam**, and choose it again on the page that says what is new.
4. Press Broam's icon in T3 Code. It opens four pages: **Budgets**, **Notifications**, **Environments** and **Reporting**.

## 3. Update the hook in each environment

In each environment, run `setup` with the version of the image:

```sh
npx @wyrd-company/broam-hook@<version> setup <Broam's address>
```

From `0.1.2` or later, open threads go on undisturbed. From `0.1.0` or `0.1.1`, the update reaches into them once, as joining does: read [Threads that are open when you join](setup.md#threads-that-are-open-when-you-join) before it.

## 4. Replace each limit by type of work

In Broam 0.1 you could limit a type of work, such as dependency updates at 5%, across all budgets. In 0.2 a budget covers a type of work instead. A limit that you have set goes on holding after the update, with the same figures, until you decide. It stands under **Notifications**, and no new one can be set.

- **Add budget** opens the form of a budget for the type, with the limit's share and **Never borrows** turned on. Press **Add budget** in the form to save it. That ends the limit.
- **Drop the limit** ends it. The work is then held by its other budgets alone.

What is different with a budget:

- **It sets its share aside.** The share comes out of **Unassigned**, and the limit took nothing from anybody. When less is free than the limit allowed, the form begins with what is free and says so, as in **Codex 4%, the limit was 5%**.
- **The work counts there and no longer in its project.** A dependency update in Storefront used Storefront's share until now, and uses the share of **Dependency updates** from then on. Work inside an epic is the exception: it goes on counting in the epic, which the limit held as well.

**Undo** at the bottom of the page brings the limit back, for ten minutes.

## 5. Check your workflows

This concerns you only when workflows of your own [ask Broam for a start](start-work-from-a-workflow.md). A start with an `owner` that has a budget counts there, whatever its type of work. Leave `owner` out of a start whose work should count in the budget for its type.

## What Reporting knows of older weeks

Weeks that ended before the update show what each budget, type of work and person used. Broam 0.1 did not write down the rest. So they have no shares, loans or extra usage, and their scheduled work is in **Nobody registered**. The week in which you update and all later ones have everything.

## Where things are now

| In Broam 0.1, on the one page | In Broam 0.2 |
| --- | --- |
| Held threads, overrides | The [open row](budget-page.md#open-a-row) of their budget, overrides as **Extra usage** |
| A finished epic, with **Undo** | The open row of the budget that has its share |
| A planned epic, a reset to claim, an agent that is not held | **Notifications** |
| Promotions, resets, other limits, models | The [open column](budget-page.md#open-a-column) of their provider |
| **Only measure**, **Remove** beside an environment | The switch **Held to budgets** and **Disconnect**, under **Environments** |
| What each person used | **Reporting** |

## Go back to 0.1

You need the copy from step 1. What changed after it is lost: shares, budgets, overrides and the weeks that ended since.

1. Put the copy back in the place of the converted files. This deletes the state that Broam has now:

   ```sh
   docker compose stop broam
   docker compose run --rm -T --no-deps --entrypoint sh broam -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < broam-state-0.1.tar
   ```

2. In `compose.yml`, set `image:` back to the version that you had, and run `docker compose up -d broam`.
3. In each environment, run `setup` again with that version of the hook, as in step 3.
4. The plugin of 0.2 goes on showing budgets in threads and above the message box, but its pages need the service of 0.2. To have the page of 0.1 back, open **Broam** under **Plugins** in Kiroshi, choose **Versions** and **Remove Broam**. Then choose **Add from a folder or registry** and add `@wyrd-company/kiroshi-plugin-broam` from `https://registry.npmjs.org` in the version that you had. Before you update the next time, remove it and add it again from the list.

When Broam 0.1 says that a file **was made by a newer version of Broam**, the copy is not back yet.
