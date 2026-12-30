// The end of an epic: the button that finishes one, and the line at the top of the page for each that is finished,
// by an agent or a person, with Undo and Dismiss.
import { controlIdentityKey, patchChildren, reuseButton } from "./dom.mjs";
import { andList, coveredByEpic, formatClockTime, formatDate, formatShortTime, pct } from "./format.mjs";

export function renderFinishButton(ctx, { epic, name, onRefused = null }) {
  const { doc, h, reuseNode, state, hasOpenPress, mutationsDisabled, startPress } = ctx;
  const scopeKey = `finish:${epic}`;
  // It ends the epic in the division that this draws. Another one makes another button, so a press that began before counts for nothing.
  const payload = { revision: state.overview.division.revision, epic };
  return reuseButton(doc, h, reuseNode, controlIdentityKey("finish-epic", payload), {
    attrs: { "data-action": "finish-epic", "data-epic": epic },
    ariaLabel: `Finish epic ${name}`,
    iconName: "circle-check",
    text: "Finish epic",
    disabled: mutationsDisabled() || hasOpenPress(scopeKey),
    onclick: () => {
      state.detailError = null;
      void startPress({
        scopeKey,
        action: "epic.finish",
        payload,
        label: `Finish ${name}`,
        summary: `${name} is finished.`,
        ...(onRefused ? { onRefused: (refused) => onRefused(refused.message), onLocalError: onRefused } : {}),
      });
    },
  });
}

/** The share that an epic had, such as "40%, and 20% on Codex". */
export function returnedWords({ share, exceptions }) {
  const others = exceptions.map((one) => `${pct(one.share)} on ${one.pool.name}`);
  return others.length > 0 ? `${pct(share)}, and ${andList(others)}` : pct(share);
}

/** When an epic was finished, such as "Sat 00:10", or "7 March 00:10" once the day of the week no longer says it. */
function finishedAt(at, now) {
  return Date.parse(now) - Date.parse(at) < 6 * 86_400_000 ? formatShortTime(at, { nowMs: Date.parse(now) }) : `${formatDate(at)} ${formatClockTime(at)}`;
}

/** What became of the share that a finished epic had. `refusal` says why its end cannot be undone, which is so because its share is gone. */
function becameOf({ returned, "counts-in": into }, refusal) {
  if (!returned) return refusal ? `${refusal} ` : "";
  const share = returnedWords(returned);
  if (refusal) return `It had ${share}. Something newer has taken that. `;
  return `Its ${share}${returned.exceptions.length > 0 ? ", are" : " is"} back in ${into.name}. `;
}

function describe(one, now, refusal) {
  const who = one.by ? `Finished by ${one.by}` : `Reported by an agent on ${one.workspace?.name ?? "an environment"}`;
  return `${becameOf(one, refusal)}${who}, ${finishedAt(one.at, now)}.`;
}

export function renderFinished(ctx, makeAlert) {
  const { doc, h, reuseNode, state, hasOpenPress, mutationsDisabled, startPress, openAddForm } = ctx;
  const out = [];
  for (const one of state.overview?.finished ?? []) {
    const formKey = `finished:${one.epic}`;
    if (state.addForm?.key === formKey) continue;
    const refusal = state.undoRefusals?.get(one.change) ?? null;
    const [undoKey, dismissKey] = [`undo:${one.change}`, `dismiss:${one.change}`];
    const busy = mutationsDisabled() || hasOpenPress(undoKey) || hasOpenPress(dismissKey);
    const undoBtn = refusal
      ? reuseButton(doc, h, reuseNode, controlIdentityKey("finished-add", { finish: one.change }), {
          text: "Add budget",
          disabled: busy,
          onclick: () =>
            openAddForm({
              key: formKey,
              name: one.name,
              owner: one.epic,
              shareText: one.returned?.share ?? "",
              exceptions: (one.returned?.exceptions ?? []).map(({ pool, share }) => ({ pool: pool.id, share })),
              covers: coveredByEpic(state.overview, one.epic),
            }),
        })
      : reuseButton(doc, h, reuseNode, controlIdentityKey("finished-undo", { undo: one.change }), {
          attrs: { "data-action": "finished-undo", "data-change-id": one.change },
          ariaLabel: `Undo the end of ${one.name}`,
          iconName: "undo-2",
          text: "Undo",
          disabled: busy,
          onclick: () =>
            void startPress({
              scopeKey: undoKey,
              action: "change.undo",
              payload: { undo: one.change },
              label: `Undo ${one.name} is finished`,
              summary: `${one.name} goes on.`,
              isUndo: true,
              undoTargetId: one.change,
              meta: { epic: one.epic },
              okFocus: () => [`twist-${one.epic}`],
              onRefused: (refused) => {
                state.undoRefusals = new Map(state.undoRefusals ?? []).set(one.change, refused.message);
              },
              refusedFocus: () => [controlIdentityKey("finished-add", { finish: one.change })],
            }),
        });
    const dismissBtn = reuseButton(doc, h, reuseNode, controlIdentityKey("finished-dismiss", { finish: one.change }), {
      className: "b-btn b-ghost",
      attrs: { "data-action": "finished-dismiss", "data-change-id": one.change },
      ariaLabel: `Dismiss ${one.name}`,
      text: "Dismiss",
      disabled: busy,
      onclick: () =>
        void startPress({
          scopeKey: dismissKey,
          action: "epic.dismiss",
          payload: { finish: one.change },
          label: `Dismiss ${one.name}`,
          summary: `${one.name} stays finished.`,
          okFocus: () => ["section-shares-head"],
        }),
    });
    const acts = reuseNode(`finished-acts:${one.change}`, () => h("span", { class: "b-acts" }));
    patchChildren(acts, [undoBtn, dismissBtn]);
    out.push(
      makeAlert(`banner-finished:${one.change}`, {
        cls: "b-alert b-plan",
        role: null,
        iconName: "circle-check",
        lead: `${one.name} is finished. `,
        body: describe(one, state.overview.at, refusal),
        actions: [acts],
      }),
    );
  }
  return out;
}
