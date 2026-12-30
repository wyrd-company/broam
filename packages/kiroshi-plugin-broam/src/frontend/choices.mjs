// The ways on for a blocked thread, shared by the thread's details and the choices above the message box:
// what each press sends, the order of the amounts, a typed amount, and a press whose outcome is unknown.
import {
  controlIdentityKey,
  createIcon,
  dismissPressIdentityKey,
  patchChildren,
  retryPressIdentityKey,
  reuseButton,
  safeActiveElement,
  syncInputValue,
} from "./dom.mjs";
import { formatElapsedSeconds, formatLasts, parseOverrideAmount, pct, round1 } from "./format.mjs";

const ELAPSED_TICK_MS = 1_000;

export const threadKeyOf = (ref) => (ref ? `${ref.environmentId}\0${ref.threadId}` : "");

export function threadPoolIds(drawn) {
  const ids = new Set();
  for (const u of drawn?.used ?? []) {
    if (u?.pool?.id) ids.add(u.pool.id);
  }
  for (const r of drawn?.blocked?.reasons ?? []) {
    if (r?.pool) ids.add(r.pool);
  }
  return [...ids].sort();
}

export function buildOverridePayload(drawn, amount) {
  const normalizedAmount = amount === "no-limit" || amount === "custom" ? amount : round1(amount);
  return {
    thread: drawn.thread,
    "provider-instance": drawn.model["provider-instance"],
    model: drawn.model.model,
    amount: normalizedAmount,
    ...((drawn.state === "held" || drawn.state === "answering") && drawn["held-run"] ? { "held-run": drawn["held-run"] } : {}),
  };
}

export function buildMovePayload(drawn, ap) {
  return {
    thread: drawn.thread,
    "provider-instance": ap["provider-instance"],
    model: ap.model,
    ...(drawn["held-run"] ? { "held-run": drawn["held-run"] } : {}),
  };
}

export function buildAskPayload(drawn) {
  return {
    thread: drawn.thread,
    "provider-instance": drawn.model["provider-instance"],
    model: drawn.model.model,
    ...(drawn["held-run"] ? { "held-run": drawn["held-run"] } : {}),
  };
}

/** What an override of this thread is for. `prefix` names the surface that draws its controls. */
export const overrideContextOf = (prefix, drawn) => {
  const payload = buildOverridePayload(drawn, "custom");
  const pools = threadPoolIds(drawn);
  return {
    pools,
    key: controlIdentityKey(`${prefix}-another`, payload, pools),
    btnKey: controlIdentityKey(`${prefix}-another-btn`, payload, pools),
    inputKey: controlIdentityKey(`${prefix}-another-input`, payload, pools),
  };
};

export function oldestEstimatedReadAt(used) {
  const times = (used ?? []).filter((u) => u.estimated && u["read-at"]).map((u) => u["read-at"]);
  if (times.length === 0) return null;
  return times.reduce((oldest, cur) => (Date.parse(cur) < Date.parse(oldest) ? cur : oldest));
}

export function isProviderLimitBlocked(blocked) {
  return Boolean(blocked?.reasons?.some((r) => r.kind === "provider-limit"));
}

export function reserveLeavesText(reserveLeft, amount) {
  if (typeof reserveLeft !== "number" || !Number.isFinite(reserveLeft)) return "";
  const left = round1(reserveLeft - amount);
  return left >= 0 ? `reserve ${pct(left)}` : "reserve used up";
}

/**
 * Keeps the amounts where they are while the pointer or the focus is among them, so a renewal never puts
 * another amount under a press. New ones are added at the end until both have left.
 */
export function createAmountOrder({ root, nodeCache, groupKey, latestAmounts, render }) {
  let pointerInside = false;
  let focusInside = false;
  let pinned = null;
  let appended = [];
  let pinnedFor = null;

  const reset = () => {
    pinned = null;
    appended = [];
    pinnedFor = null;
  };

  const settle = () => {
    if (pointerInside || focusInside) return;
    const latest = latestAmounts();
    if (!latest || !pinned) return;
    const normalized = latest.map((a) => round1(a));
    const same = appended.length === 0 && normalized.length === pinned.length && normalized.every((v, i) => v === pinned[i]);
    if (!same) {
      reset();
      render();
    }
  };

  return {
    reset() {
      pointerInside = false;
      focusInside = false;
      reset();
    },
    resolve(amounts, contextKey) {
      const incoming = (amounts ?? []).map((a) => round1(a));
      const group = nodeCache.get(groupKey);
      const active = safeActiveElement(root);
      const isInside = pointerInside || focusInside || Boolean(active && group?.contains(active));
      if (isInside && pinned && pinnedFor === contextKey) {
        const incomingSet = new Set(incoming);
        pinned = pinned.filter((a) => incomingSet.has(a));
        const pinnedSet = new Set(pinned);
        appended = appended.filter((a) => incomingSet.has(a) && !pinnedSet.has(a));
        const seen = new Set([...pinned, ...appended]);
        for (const a of incoming) {
          if (!seen.has(a)) appended.push(a);
        }
        return { pinned, appended };
      }
      pinned = incoming;
      appended = [];
      pinnedFor = contextKey;
      return { pinned, appended };
    },
    watch(el) {
      const onEnter = () => {
        pointerInside = true;
      };
      const onLeave = () => {
        if (!pointerInside) return;
        pointerInside = false;
        settle();
      };
      el.addEventListener("pointerenter", onEnter);
      el.addEventListener("mouseenter", onEnter);
      el.addEventListener("pointerleave", onLeave);
      el.addEventListener("mouseleave", onLeave);
      el.addEventListener("focusin", () => {
        focusInside = true;
      });
      el.addEventListener("focusout", (e) => {
        const next = e.relatedTarget;
        if (!next || !el.contains(next)) {
          focusInside = false;
          settle();
        }
      });
      return el;
    },
  };
}

/** Counts the seconds in the element that says since when, for as long as there is one. */
export function createElapsedTicker(shell, signal) {
  let timer = null;
  const stop = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  return {
    stop,
    sync() {
      if (!shell.querySelector("[data-elapsed-since]")) return stop();
      if (timer !== null) return;
      timer = setInterval(() => {
        const node = shell.querySelector("[data-elapsed-since]");
        if (signal?.aborted || !node) return stop();
        node.textContent = formatElapsedSeconds(node.getAttribute("data-elapsed-since"));
      }, ELAPSED_TICK_MS);
      timer?.unref?.();
    },
  };
}

/** A press that Broam has not answered, with the same press again as the way on. Without `onDismiss` it is the only one. */
export function renderOpenPress({ doc, h, reuseNode, prefix, disabled, onRetry, onDismiss }, press) {
  const retryBtn = reuseButton(doc, h, reuseNode, retryPressIdentityKey(`${prefix}-retry-press`, press), {
    className: "b-btn b-primary",
    disabled,
    text: "Try again",
    onclick: () => onRetry(press),
  });
  const dismissBtn = onDismiss
    ? reuseButton(doc, h, reuseNode, dismissPressIdentityKey(`${prefix}-dismiss-press`, press), {
        className: "b-btn b-ghost",
        disabled,
        text: "Dismiss",
        onclick: () => onDismiss(press),
      })
    : null;
  const boxKey = `w-press-box:${press.scopeKey}:${press.id}`;
  return reuseNode(
    boxKey,
    () => h("div", { class: "w-press-box", role: "alert" }),
    (el) => {
      const acts = reuseNode(`${boxKey}:acts`, () => h("div", { class: "b-acts" }));
      patchChildren(acts, [retryBtn, dismissBtn]);
      patchChildren(el, [h("p", { class: "b-line b-error" }, createIcon(doc, "circle-alert"), h("span", null, `Outcome unknown: ${press.label}.`)), acts]);
    },
  );
}

export const renderCheckingPress = ({ doc, h }) => h("p", { class: "b-line", role: "status" }, createIcon(doc, "loader-circle", "spin"), "No answer. Checking…");

export const renderRefusal = ({ doc, h }, message) => h("p", { class: "b-line b-error", role: "alert" }, createIcon(doc, "circle-alert"), h("span", null, message));

/**
 * A typed amount. `form` is `{ text, tried }`. Enter in the field presses the button, unless `isPressOnly`:
 * then it goes to the button, where the person presses it.
 */
export function renderAnotherForm({ doc, h, root, reuseNode, prefix, form, drawn, offer, ctx, label, isBusy, canSend, isPressOnly = false, onInput, onCancel, onSubmit, render }) {
  const parsed = parseOverrideAmount(form.text);
  const showInvalid = !parsed.ok && (form.tried || form.text.trim() !== "");
  const hintText = parsed.ok ? (formatLasts(offer["minutes-for-each-percent"], parsed.value) ?? "") : parsed.message;
  const hintId = "broam-another-hint";

  const labelEl = reuseNode(
    `w-another-label:${ctx.key}`,
    () => h("label", { class: "b-sr", for: "broam-another-input" }),
    (el) => {
      if (el.textContent !== label) el.textContent = label;
    },
  );

  const submitPayload = parsed.ok ? buildOverridePayload(drawn, parsed.value) : null;
  const submitKey = controlIdentityKey(`${prefix}-another-submit`, submitPayload ?? buildOverridePayload(drawn, "invalid"), ctx.pools);
  const submitBtn = reuseButton(doc, h, reuseNode, submitKey, {
    type: "submit",
    className: "b-btn b-primary",
    disabled: !parsed.ok || !canSend(),
    ariaBusy: isBusy,
    iconName: isBusy ? "loader-circle" : null,
    iconCls: isBusy ? "spin" : "",
    text: "Override",
  });

  const inputEl = reuseNode(
    ctx.inputKey,
    () => {
      const inp = h("input", {
        id: "broam-another-input",
        "data-focus": ctx.inputKey,
        type: "text",
        inputmode: "decimal",
        autocomplete: "off",
      });
      inp.value = form.text;
      inp.addEventListener("input", (e) => inp._onInput?.(e));
      inp.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        if (e.isComposing) e.preventDefault();
        else inp._onEnter?.(e);
      });
      return inp;
    },
    (inp) => {
      // Never write to a text field while somebody is in it, so typing and IME composition are never disturbed.
      syncInputValue(root, inp, form.text);
      if (showInvalid) inp.setAttribute("aria-invalid", "true");
      else inp.removeAttribute("aria-invalid");
      if (hintText) inp.setAttribute("aria-describedby", hintId);
      else inp.removeAttribute("aria-describedby");
      inp._onInput = (e) => onInput(e.currentTarget.value);
      inp._onEnter = isPressOnly
        ? (e) => {
            e.preventDefault();
            submitBtn.focus();
          }
        : null;
    },
  );

  const fieldSpan = reuseNode(`w-another-field:${ctx.key}`, () => h("span", { class: "b-field" }, inputEl, h("span", { "aria-hidden": "true" }, "%")));
  patchChildren(fieldSpan, [inputEl, fieldSpan.lastChild]);

  const hintEl = hintText
    ? reuseNode(
        `w-another-hint:${ctx.key}`,
        () => h("span", { id: hintId }),
        (el) => {
          el.className = showInvalid ? "b-error" : "b-dim";
          if (el.textContent !== hintText) el.textContent = hintText;
        },
      )
    : null;

  const formEl = reuseNode(
    `w-another-form:${ctx.key}`,
    () => {
      const el = h("form", { class: "b-another", novalidate: true });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          el._onEscape?.();
        }
      });
      el.addEventListener("submit", (e) => {
        e.preventDefault();
        el._onSubmit?.();
      });
      return el;
    },
    (el) => {
      el._onEscape = onCancel;
      el._onSubmit = () => {
        form.tried = true;
        if (submitPayload && canSend()) onSubmit(submitPayload);
        else render();
      };
    },
  );

  patchChildren(formEl, [labelEl, fieldSpan, submitBtn, hintEl]);
  return formEl;
}
