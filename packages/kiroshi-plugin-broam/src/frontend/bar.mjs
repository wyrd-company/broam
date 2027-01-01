import { insideFirst, partOfWeek, shareWarning } from "./providers.mjs";
// The week division bar: drag edges within Broam's [least, most] bounds, or press any number to type.
// Never computes budget rules; reads all shares, bounds and usage from Broam's Division.
import { andList, fullName, pct, poolNameById, startingShareOf, targetKey } from "./format.mjs";
import { createProviderMark, patchChildren, patchWhenChanged, reuseButton, syncInputValue } from "./dom.mjs";

/** Single validator for an active pointer drag or keyboard share move across renewals and session changes. */
export function checkActiveDrag(drag, { sessionId, overview }) {
  if (!drag) return { holds: false, reason: "none" };
  if (drag.sessionId !== sessionId) return { holds: false, reason: "session" };
  const division = overview?.division;
  if (!division) return { holds: false, reason: "missing" };
  if (drag.poolId !== null && !(division.pools ?? []).some((p) => p.id === drag.poolId)) {
    return { holds: false, reason: "pool-gone" };
  }
  const current = startingShareOf(division, drag.target, drag.poolId);
  if (!current.exists || current.share === null) {
    return { holds: false, reason: "target-gone" };
  }
  if (current.share !== drag.startShare) {
    return { holds: false, reason: "share-changed", peerShare: current.share };
  }
  return { holds: true, reason: "ok" };
}

export function readShareInfo(division, target, poolId) {
  if (target.kind === "reserve") {
    const rp = poolId ? division.reserve.pools.find((x) => x.pool === poolId) : null;
    return rp
      ? { share: rp.share, least: rp.least, most: rp.most, differs: rp.differs, used: undefined }
      : { share: division.reserve.share, least: division.reserve.least, most: division.reserve.most, differs: false, used: undefined };
  }
  const budget = division.budgets.find((b) => b.id === target.budget);
  if (!budget) return { share: 0, least: null, most: null, differs: false, used: undefined, ownShare: 0, ownUsed: undefined };
  if (!poolId) {
    return {
      share: budget.share,
      least: budget.least,
      most: budget.most,
      differs: false,
      used: undefined,
      ownShare: budget["share-beside-epics"],
      ownUsed: undefined,
    };
  }
  const bp = budget.pools.find((x) => x.pool === poolId);
  if (!bp) return { share: budget.share, least: budget.least, most: budget.most, differs: false, used: undefined, ownShare: budget["share-beside-epics"], ownUsed: undefined };
  return {
    share: bp.share,
    least: bp.least,
    most: bp.most,
    differs: bp.differs,
    used: bp.used,
    ownShare: bp.own.share,
    ownUsed: bp.own.used,
  };
}

/** A share number that turns into a numeric input when `typing` is true. */
export function renderShareControl({ doc, h, root, reuseNode, focusId, name, value, text, typing, disabled, bad, label, onType, onText, onSave, onCancel }) {
  if (!typing) {
    const ownerDoc = doc ?? root?.ownerDocument ?? root?.host?.ownerDocument;
    return reuseButton(ownerDoc, h, reuseNode, focusId, {
      className: "d-num",
      disabled,
      ariaLabel: `${label ?? `${name}’s share`}: ${pct(value)}. Change`,
      text: pct(value),
      stopPropagation: true,
      onclick: onType,
    });
  }
  const inputKey = `${focusId}-input`;
  const input = reuseNode(
    inputKey,
    () => {
      const inp = h("input", {
        type: "text",
        inputmode: "decimal",
        autocomplete: "off",
        "data-focus": inputKey,
      });
      inp.value = String(text ?? value);
      inp.addEventListener("click", (event) => event.stopPropagation());
      inp.addEventListener("input", (event) => inp._onText?.(event.currentTarget.value));
      inp.addEventListener("keydown", (event) => {
        if (event.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          inp._onSave?.();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          inp._onCancel?.();
        }
      });
      return inp;
    },
    (inp) => {
      const aria = label ?? `${name}’s share, in percent`;
      if (inp.getAttribute("aria-label") !== aria) inp.setAttribute("aria-label", aria);
      if (bad) inp.setAttribute("aria-invalid", "true");
      else inp.removeAttribute("aria-invalid");
      syncInputValue(root, inp, text ?? String(value));
      inp._onText = onText;
      inp._onSave = onSave;
      inp._onCancel = onCancel;
    },
  );
  const wrap = reuseNode(`share-field:${focusId}`, () => h("span", { class: "b-field d-field" }, input, h("span", null, "%")));
  patchChildren(wrap, [input, wrap.lastChild]);
  return wrap;
}

/** Thin visual division strip shown inside AddBudget on narrow screens. */
export function renderStrip({ h, reuseNode = null, stripKey = "d-strip", division, freshBudgetId }) {
  const buildSegments = () => {
    const topLevel = division.budgets.filter((b) => b.product === null && b.id !== "unassigned");
    const segments = [];
    for (const b of topLevel) {
      const inner = division.budgets.filter((e) => e.product === b.id);
      if (inner.length > 0) {
        for (const e of inner) {
          segments.push(h("i", { class: `d-epic${e.id === freshBudgetId ? " d-new" : ""}`, style: `flex-grow:${Math.max(e.share, 0.01)}` }));
        }
        segments.push(h("i", { class: b.id === freshBudgetId ? "d-new" : null, style: `flex-grow:${Math.max(b["share-beside-epics"], 0.01)}` }));
      } else {
        segments.push(h("i", { class: b.id === freshBudgetId ? "d-new" : null, style: `flex-grow:${Math.max(b.share, 0.01)}` }));
      }
    }
    const unassigned = division.budgets.find((b) => b.id === "unassigned");
    segments.push(h("i", { class: "d-un", style: `flex-grow:${Math.max(unassigned?.share ?? 0, 0.01)}` }));
    segments.push(h("i", { class: "d-res", style: `flex-grow:${Math.max(division.reserve.share, 0.01)}` }));
    return segments;
  };
  if (!reuseNode) return h("div", { class: "d-strip", "aria-hidden": "true" }, buildSegments());
  const sig = JSON.stringify([
    freshBudgetId,
    division.reserve.share,
    division.budgets.map((b) => [b.id, b.product, b.share, b["share-beside-epics"]]),
  ]);
  return patchWhenChanged(reuseNode(stripKey, () => h("div", { class: "d-strip", "aria-hidden": "true" })), sig, buildSegments);
}

/** Interactive week division bar with draggable/keyboard edges and inline typing. */
export function renderBar({
  doc,
  h,
  root,
  shell,
  reuseNode,
  signal,
  sessionId,
  baseDivision,
  division,
  poolId,
  columns,
  vertical,
  typing,
  texts,
  badKeys,
  disabled,
  freshBudgetId,
  formBudgetId = freshBudgetId,
  dragState,
  registerActiveDrag,
  onDragStart,
  onDragLive,
  onDragCancel,
  onDragCommit,
  onKeyMove,
  onType,
  onText,
  onSave,
  onCancel,
  /** Leads to where the shares of one provider's allowances are set apart. */
  onSeparate,
}) {
  const selected = columns.find((column) => column.pools[0]?.id === poolId);
  const poolName = selected?.name;
  // Use the same lines in every block. Hidden limits still constrain share edits.
  const lanes = (selected ? [selected] : columns).flatMap(({ pools, open }) =>
    pools.filter((pool) => !pool.inside || open ||
      (selected && insideFirst(pool, division)) ||
      division.budgets.some((budget) => insideFirst(pool, division, budget))));

  const sharesOn = (pools, target) => pools.map(({ id }) => readShareInfo(division, target, id).share);
  const isOne = (shares) => new Set(shares).size <= 1;
  /** With one provider chosen, an edge stands for one share. It rests beside a block that has more than one. */
  const isMovable = (target) => !selected || isOne(sharesOn(selected.pools, target));
  /** Both shares of a block whose allowances differ, such as "12% / 30%", or `null` for one that has a single share. */
  const separate = (shares) => (isOne(shares) ? null : shares.map(pct).join(" / "));
  const allowances = selected?.groups.map(([pool]) => pool) ?? [];
  const separateOn = (target) => separate(sharesOn(allowances, target));
  const separateOwn = (budget) => separate(allowances.map(({ id }) => readShareInfo(division, { kind: "budget", budget: budget.id }, id).ownShare));

  const barEl = reuseNode("bar-root", () => h("div", { class: "d-bar", role: "group" }));

  const displayedShare = (target) => {
    const info = readShareInfo(division, target, poolId);
    if (selected) {
      const bounds = selected.pools.map((p) => readShareInfo(division, target, p.id));
      info.least = Math.max(...bounds.map((v) => v.least));
      info.most = Math.min(...bounds.map((v) => v.most));
      info.differs = bounds.some((v) => v.differs);
    }
    const key = targetKey(target);
    if (dragState && dragState.key === key) {
      return { ...info, share: dragState.value };
    }
    return info;
  };

  // During a pointer drag, visually adjust the parent/unassigned remainder so the bar stays balanced until pointerup calls shares.preview.
  const visualDelta = (() => {
    if (!dragState) return { target: null, delta: 0, parentId: null };
    const info = readShareInfo(division, dragState.target, poolId);
    const budget = dragState.target.kind === "budget" ? division.budgets.find((b) => b.id === dragState.target.budget) : null;
    return { target: dragState.target, delta: dragState.value - info.share, parentId: budget?.product ?? null };
  })();

  const unassignedInfo = readShareInfo(division, { kind: "budget", budget: "unassigned" }, poolId);
  const unassignedShare = Math.max(0, unassignedInfo.share - (visualDelta.target && visualDelta.parentId === null ? visualDelta.delta : 0));

  const ownShareOf = (budget) => {
    const info = readShareInfo(division, { kind: "budget", budget: budget.id }, poolId);
    let own = info.ownShare ?? info.share;
    if (visualDelta.target) {
      if (visualDelta.parentId === budget.id) own = Math.max(0, own - visualDelta.delta);
      else if (visualDelta.target.kind === "budget" && visualDelta.target.budget === budget.id) own = Math.max(0, own + visualDelta.delta);
    }
    return own;
  };

  const roundTenths = (n) => Math.round(n * 10) / 10;

  const makeEdge = ({ target, name, back = false, beside = true }) => {
    if (!isMovable(target)) return null;
    const isResting = disabled || !beside;
    const info = displayedShare(target);
    if (info.least === null || info.most === null) return null;
    const min = roundTenths(info.least);
    const max = roundTenths(info.most);
    const now = info.share;
    const key = targetKey(target);
    const clamp = (value) => {
      if (min >= max) return min;
      if (Math.floor(max) < Math.ceil(min)) {
        return Math.max(min, Math.min(max, roundTenths(value)));
      }
      const rounded = Math.round(value);
      if (rounded < min) return min;
      if (rounded > max) return max;
      return rounded;
    };

    const onPointerDown = (event) => {
      if (isResting) return;
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const handle = event.currentTarget;
      const ownerDoc = handle.ownerDocument;
      const win = ownerDoc?.defaultView ?? globalThis;
      const pointerId = event.pointerId;
      handle.focus();
      const rect = barEl.getBoundingClientRect();
      const size = Math.max(1, vertical ? rect.height : rect.width);
      const from = vertical ? event.clientY : event.clientX;
      const start = now;
      const baseStart = startingShareOf(baseDivision ?? division, target, poolId).share;
      let latest = start;
      let finished = false;
      let captured = false;

      if (typeof pointerId === "number" && typeof shell?.setPointerCapture === "function") {
        try {
          shell.setPointerCapture(pointerId);
          captured = true;
        } catch {
          // Synthetic pointer events in tests may not be capturable.
        }
      }

      const cleanup = () => {
        if (finished) return false;
        finished = true;
        win.removeEventListener("pointermove", onMove);
        win.removeEventListener("pointerup", onUp);
        win.removeEventListener("pointercancel", onPointerCancel);
        win.removeEventListener("blur", onBlur);
        win.removeEventListener("keydown", onKeyDown, true);
        ownerDoc?.removeEventListener("visibilitychange", onVisibility);
        shell?.removeEventListener("lostpointercapture", onLostCapture);
        signal?.removeEventListener("abort", onAbort);
        if (captured && typeof shell?.releasePointerCapture === "function") {
          try {
            if (shell.hasPointerCapture?.(pointerId)) shell.releasePointerCapture(pointerId);
          } catch {
            // Ignore if already released.
          }
        }
        registerActiveDrag?.(null, dragRecord);
        return true;
      };

      const cancel = (focusKey = null) => {
        if (!cleanup()) return;
        onDragCancel(focusKey);
      };

      const dragRecord = {
        sessionId,
        key,
        target,
        poolId,
        startShare: baseStart,
        cancel: () => cancel(null),
      };

      const matchesPointer = (ev) => pointerId === undefined || ev.pointerId === undefined || ev.pointerId === pointerId;

      const onMove = (moveEvent) => {
        if (finished || !matchesPointer(moveEvent)) return;
        const currentPos = vertical ? moveEvent.clientY : moveEvent.clientX;
        const next = clamp(start + ((back ? -1 : 1) * 100 * (currentPos - from)) / size);
        if (next !== latest) {
          latest = next;
          onDragLive({ key, target, value: next });
        }
      };

      const onUp = (upEvent) => {
        if (!matchesPointer(upEvent)) return;
        if (!cleanup()) return;
        onDragLive(null);
        if (latest !== start) onDragCommit(target, latest, poolId);
      };

      const onPointerCancel = (cancelEvent) => {
        if (!matchesPointer(cancelEvent)) return;
        cancel(`edge-${key}`);
      };

      const onLostCapture = (lostEvent) => {
        if (!matchesPointer(lostEvent)) return;
        cancel(`edge-${key}`);
      };

      const onBlur = () => cancel(null);
      const onVisibility = () => {
        if (ownerDoc?.visibilityState === "hidden") cancel(null);
      };
      const onKeyDown = (keyEvent) => {
        if (keyEvent.key === "Escape") {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          cancel(`edge-${key}`);
        }
      };
      const onAbort = () => cancel(null);

      onDragStart?.();
      registerActiveDrag?.(dragRecord);
      win.addEventListener("pointermove", onMove);
      win.addEventListener("pointerup", onUp);
      win.addEventListener("pointercancel", onPointerCancel);
      win.addEventListener("blur", onBlur);
      win.addEventListener("keydown", onKeyDown, true);
      ownerDoc?.addEventListener("visibilitychange", onVisibility);
      shell?.addEventListener("lostpointercapture", onLostCapture);
      signal?.addEventListener("abort", onAbort, { once: true });
    };

    const keyStep = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 5, PageDown: -5 };
    const edgeKey = `edge-${key}`;
    return reuseNode(
      edgeKey,
      () => {
        const el = h("button", { type: "button", role: "slider", "data-focus": edgeKey });
        el.addEventListener("pointerdown", (ev) => el._onPointerDown?.(ev));
        el.addEventListener("keydown", (ev) => el._onKeyDown?.(ev));
        return el;
      },
      (el) => {
        el.className = `d-edge${back ? " d-back" : ""}`;
        el.disabled = Boolean(isResting);
        el.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
        el.setAttribute("aria-label", `${name}’s share${poolName ? ` of ${poolName}` : ""}`);
        el.setAttribute("aria-valuemin", String(min));
        el.setAttribute("aria-valuemax", String(max));
        el.setAttribute("aria-valuenow", String(now));
        el.setAttribute("aria-valuetext", pct(now));
        el._onPointerDown = onPointerDown;
        el._onKeyDown = (event) => {
          if (isResting) return;
          if (event.key === "Enter") {
            event.preventDefault();
            onType(target, "bar", poolId);
            return;
          }
          let next = null;
          if (event.key in keyStep) next = clamp(now + keyStep[event.key]);
          else if (event.key === "Home") next = min;
          else if (event.key === "End") next = max;
          if (next !== null) {
            event.preventDefault();
            const baseStart = startingShareOf(baseDivision ?? division, target, poolId).share;
            (onKeyMove ?? onDragCommit)(target, next, poolId, baseStart, {
              repeat: Boolean(event.repeat),
              pressKey: event.key,
              pressCode: event.code ?? "",
              moved: next !== now,
            });
          }
        };
      },
    );
  };

  const makeLeaf = ({ leafKey, target, name, value, cls = "", editable = true, differs = false, budget, both = null }) => {
    const key = target ? targetKey(target) : leafKey ?? name;
    const isTyping = Boolean(target && typing?.at === "bar" && typing.key === key);
    const tiny = isTyping ? " d-typing" : "";
    const readings = budget && lanes.map((pool) => {
      const own = budget.pools.find((bp) => bp.pool === pool.id)?.own;
      const used = partOfWeek(pool, own?.used);
      const share = partOfWeek(pool, own?.share);
      const unit = pool.inside?.part ? " of " + poolNameById(division, pool.inside.pool) + "’s week" : pool.inside ? " of its own limit" : "";
      const label = name + " · " + fullName(pool) + ": " + (used == null ? "No reading" : pct(used) + " of " + pct(share) + unit);
      const hot = shareWarning(pool, own);
      return h("span", { class: "d-lane" + (hot ? " d-hot" : ""), role: "img", title: label, "aria-label": label },
        vertical && !selected ? createProviderMark(doc, pool.provider, 11) : null,
        h("span", { class: "d-track", style: "inline-size:" + (pool.inside?.part ?? 100) + "%" },
          used != null && share > 0 ? h("i", { style: "inline-size:" + Math.min(100, 100 * used / share) + "%" }) : null,
          own?.line != null && own.share > 0 ? h("b", { style: "inset-inline-start:" + Math.min(100, 100 * own.line / own.share) + "%" }) : null),
        selected ? h("em", null, used == null ? "No reading" : pct(used) + " used") : null);
    });

    const controlNode =
      editable && target && both
        ? reuseButton(doc, h, reuseNode, `bar-separate-${key}`, {
            className: "d-num d-both",
            disabled,
            ariaLabel: `${name}’s shares: ${andList(allowances.map((pool, at) => `${pct(sharesOn(allowances, target)[at])} of ${fullName(pool)}`))}. Change`,
            text: both,
            onclick: () => onSeparate(target, selected),
          })
        : editable && target
        ? renderShareControl({
            doc,
            h,
            root,
            reuseNode,
            focusId: `bar-share-${key}`,
            name,
            value,
            text: texts[key],
            typing: isTyping,
            disabled,
            bad: badKeys.includes(key),
            onType: () => onType(target, "bar", poolId),
            onText: (t) => onText(target, t, poolId),
            onSave,
            onCancel,
          })
        : reuseNode(
            `bar-still:${key}`,
            () => h("span", { class: "d-num d-still d-both" }),
            (el) => {
              const t = both ?? pct(value);
              if (el.textContent !== t) el.textContent = t;
            },
          );

    return reuseNode(
      `bar-leaf:${key}`,
      () => {
        const fillEl = h("div", { class: "d-lanes" });
        const nameEl = h("span", { class: "d-name" });
        const textWrap = h("span", { class: "d-text" }, nameEl);
        const leaf = h("div", null, textWrap);
        leaf._els = { fillEl, nameEl, textWrap };
        return leaf;
      },
      (leaf) => {
        leaf.className = `d-leaf ${cls}${tiny}${poolId && editable && differs ? " d-own" : ""}`.trim();
        const { fillEl, nameEl, textWrap } = leaf._els;
        if (nameEl.textContent !== name) nameEl.textContent = name;
        if (nameEl.getAttribute("title") !== name) nameEl.setAttribute("title", name);
        patchChildren(textWrap, [nameEl, controlNode]);
        if (readings) patchWhenChanged(fillEl, JSON.stringify([name, lanes, budget.pools, vertical, !!selected]), () => readings);
        patchChildren(leaf, [readings ? fillEl : null, textWrap]);
      },
    );
  };

  const grow = (n) => `flex-grow:${Math.max(n, 0.01)}`;
  const topBudgets = division.budgets.filter((b) => b.product === null && b.id !== "unassigned");
  const parts = [];

  /** Whether the block after one in its row has a single share too. What Unassigned or a product has left is set by nobody. */
  const isOneAfter = (row, at) => !row[at + 1] || isMovable({ kind: "budget", budget: row[at + 1].id });

  for (const [at, b] of topBudgets.entries()) {
    const beside = isOneAfter(topBudgets, at);
    const bTarget = { kind: "budget", budget: b.id };
    const bInfo = displayedShare(bTarget);
    const inner = division.budgets.filter((e) => e.product === b.id);
    const isFresh = b.id === freshBudgetId;
    const hasEdge = !isFresh;

    if (inner.length > 0) {
      const innerNodes = inner.map((e, place) => {
        const eTarget = { kind: "budget", budget: e.id };
        const eInfo = displayedShare(eTarget);
        const eFresh = e.id === freshBudgetId;
        const ePart = reuseNode(
          `bar-part:${e.id}`,
          () => h("div", { class: "d-part" }),
          (el) => {
            el.className = `d-part${e.id === formBudgetId ? " d-new" : ""}`;
            el.setAttribute("style", grow(eInfo.share));
          },
        );
        patchChildren(ePart, [
          makeLeaf({ target: eTarget, name: e.name, value: eInfo.share, cls: "d-epic", editable: !eFresh, differs: eInfo.differs, budget: e, both: separateOn(eTarget) }),
          !eFresh ? makeEdge({ target: eTarget, name: e.name, beside: isOneAfter(inner, place) }) : null,
        ]);
        return ePart;
      });
      const restVal = ownShareOf(b);
      const restPart = reuseNode(
        `bar-part:${b.id}:rest`,
        () => h("div", { class: "d-part" }),
        (el) => el.setAttribute("style", grow(restVal)),
      );
      patchChildren(restPart, [makeLeaf({ leafKey: `${b.id}:rest`, target: null, name: "Everything else", value: restVal, editable: false, budget: b, both: separateOwn(b) })]);
      innerNodes.push(restPart);

      const innerWrap = reuseNode(`bar-inner:${b.id}`, () => h("div", { class: "d-inner" }));
      patchChildren(innerWrap, innerNodes);

      const bPart = reuseNode(
        `bar-part:${b.id}`,
        () => h("div", { class: "d-part d-has" }),
        (el) => {
          el.className = `d-part d-has${b.id === formBudgetId ? " d-new" : ""}`;
          el.setAttribute("style", grow(bInfo.share));
        },
      );
      patchChildren(bPart, [
        makeLeaf({ target: bTarget, name: b.name, value: bInfo.share, cls: "d-top", editable: !isFresh, differs: bInfo.differs, both: separateOn(bTarget) }),
        innerWrap,
        hasEdge ? makeEdge({ target: bTarget, name: b.name, beside }) : null,
      ]);
      parts.push(bPart);
    } else {
      const bPart = reuseNode(
        `bar-part:${b.id}`,
        () => h("div", { class: "d-part" }),
        (el) => {
          el.className = `d-part${b.id === formBudgetId ? " d-new" : ""}`;
          el.setAttribute("style", grow(bInfo.share));
        },
      );
      patchChildren(bPart, [
        makeLeaf({ target: bTarget, name: b.name, value: bInfo.share, editable: !isFresh, differs: bInfo.differs, budget: b, both: separateOn(bTarget) }),
        hasEdge ? makeEdge({ target: bTarget, name: b.name, beside }) : null,
      ]);
      parts.push(bPart);
    }
  }

  const unPart = reuseNode(
    "bar-part:unassigned",
    () => h("div", { class: "d-part" }),
    (el) => el.setAttribute("style", grow(unassignedShare)),
  );
  patchChildren(unPart, [makeLeaf({ leafKey: "unassigned", target: null, name: "Unassigned", value: unassignedShare, cls: "d-un", editable: false, budget: division.budgets.find((b) => b.id === "unassigned"), both: separateOn({ kind: "budget", budget: "unassigned" }) })]);
  parts.push(unPart);

  const reserveTarget = { kind: "reserve" };
  const reserveInfo = displayedShare(reserveTarget);
  const hasReserveEdge = topBudgets.length > 0 || reserveInfo.share > 0;
  const resPart = reuseNode(
    "bar-part:reserve",
    () => h("div", { class: "d-part" }),
    (el) => el.setAttribute("style", grow(reserveInfo.share)),
  );
  patchChildren(resPart, [
    hasReserveEdge ? makeEdge({ target: reserveTarget, name: "Reserve", back: true }) : null,
    makeLeaf({ target: reserveTarget, name: "Reserve", value: reserveInfo.share, cls: "d-res", editable: true, differs: reserveInfo.differs, both: separateOn(reserveTarget) }),
  ]);
  parts.push(resPart);

  barEl.className = `d-bar${vertical ? " d-tall" : ""}${unassignedShare < 3 ? " d-shut" : ""}`;
  barEl.setAttribute("aria-label", poolName ? `${poolName}’s week, divided` : "The week, divided");
  patchChildren(barEl, parts);
  const wrap = reuseNode("bar-layout", () => h("div"));
  wrap.className = "d-layout" + (vertical ? " d-phone" : "") + (selected ? " d-one" : "");
  wrap.style.setProperty("--lanes", String(lanes.length));
  wrap.style.setProperty("--parts", String(division.budgets.length + 1));
  const labels = vertical ? null : patchWhenChanged(reuseNode("bar-labels", () => h("div", { class: "d-gut", "aria-hidden": "true" })), JSON.stringify(lanes.map((p) => [p.provider, p.name])), () =>
    lanes.map((p) => h("span", null, createProviderMark(doc, p.provider, 12), p.name)));
  patchChildren(wrap, [labels, barEl]);
  return wrap;
}

export function renderProviderTabs({ doc, h, reuseNode, division, columns, selectedPoolId, onSelect }) {
  const allTab = reuseButton(doc, h, reuseNode, "pool-tab-all", {
    className: "",
    ariaPressed: String(selectedPoolId === null),
    text: "Every provider",
    onclick: () => onSelect(null),
  });

  const poolTabs = columns.map(({ id, name, pools }) => {
    const first = pools[0]?.id;
    const differs = [division.reserve, ...division.budgets].some((b) =>
      b.pools.some((bp) => bp.differs && pools.some((p) => p.id === bp.pool)));
    return reuseButton(doc, h, reuseNode, "pool-tab-" + (first ?? id), {
      className: "",
      disabled: !first,
      ariaPressed: String(selectedPoolId === first),
      ariaLabel: name + (differs ? ", differs" : ""),
      onclick: () => onSelect(first),
      update: (btn) => patchWhenChanged(btn, JSON.stringify([name, differs]), () => [
        createProviderMark(doc, id, 15), doc.createTextNode(name), differs && h("i", { class: "d-dot", "aria-hidden": "true" }),
      ]),
    });
  });

  const wrap = reuseNode("bar-provider-tabs", () => h("div", { class: "d-where", role: "group", "aria-label": "Divide" }));
  patchChildren(wrap, [allTab, ...poolTabs]);
  return wrap;
}
