// The check before a message leaves the composer (`message-check` contribution for `wyrd.broam`), and the
// choices above the message box: for a message that was kept, for one that went into the turn in progress,
// and for a thread that is already held. It never asks for the message itself, only where it goes.
import { broamStore, callBroam } from "./api.mjs";
import {
  buildAskPayload,
  buildMovePayload,
  buildOverridePayload,
  createAmountOrder,
  createElapsedTicker,
  isProviderLimitBlocked,
  oldestEstimatedReadAt,
  overrideContextOf,
  renderAnotherForm,
  renderCheckingPress,
  renderOpenPress,
  renderRefusal,
  reserveLeavesText,
  threadKeyOf,
  threadPoolIds,
} from "./choices.mjs";
import {
  captureFocus,
  controlIdentityKey,
  createElements,
  createIcon,
  createNodeCache,
  createProviderMark,
  createRoot,
  patchChildren,
  patchWhenChanged,
  restoreFocus,
  reuseButton,
} from "./dom.mjs";
import { formatClockTime, formatElapsedSeconds, formatLasts, formatReopens, formatShortDay, isOnlyNarrowed, pct, round1, untilOf } from "./format.mjs";
import { STYLES } from "./styles.mjs";

const WATCH_MS = 4_000;
const WATCH_ANSWERING_MS = 2_000;
/** For a thread that nothing holds, in case T3 Code does not say that its turn was refused. */
const WATCH_FREE_MS = 15_000;
/** How long to watch a thread closely after its message has gone, until its turn is refused or answers. */
const WATCH_AFTER_SEND_MS = 60_000;

/** What Broam said about the last message of each thread that the person was asked about. */
const askedAnswers = new Map();
/** The messages that Broam may let the agent be asked about, so that none of them goes in another way. */
const questionedMessages = new Set();
/** Threads whose choices the person has folded away, with the run each of them waits after. */
const foldedRuns = new Map();

const threadOf = (ref) => ({ workspace: ref.environmentId, thread: ref.threadId });

const checkPayloadOf = (message) => ({
  thread: threadOf(message.thread),
  project: message.project.projectId,
  "provider-instance": message.providerInstanceId,
  model: message.model,
});

/** Without a clear answer from Broam the message goes, as if the plugin were not there. */
export async function checkMessage(message, context) {
  const answer = await callBroam(context, "turn.check", checkPayloadOf(message), { signal: context.signal });
  if (!answer.ok) return { action: "send" };
  const { sessionId } = broamStore.syncCaller(answer.result.caller, answer.sessionId);
  if (!answer.result.blocked) return { action: "send" };
  askedAnswers.set(threadKeyOf(message.thread), { messageId: message.messageId, sessionId, result: answer.result, at: Date.now() });
  return { action: "ask" };
}

export function mountMessageChoices({ element, scope, host, signal, pollMs = WATCH_MS, pollAnsweringMs = WATCH_ANSWERING_MS, pollFreeMs = WATCH_FREE_MS }) {
  const doc = element.ownerDocument;
  const root = createRoot(element, STYLES);
  const h = createElements(doc);
  const shell = h("div", { class: "broam p" });
  root.append(shell);

  const unsubSettings = broamStore.subscribeHost(host, signal);

  const state = {
    scope,
    check: null, // TurnCheck for the message the person was asked about
    threadView: null, // ThreadView while no message is asked about
    transport: null, // { kind: "unreachable"|"denied"|"unauthenticated"|"refused", message }
    busy: null, // { control }: the press that is under way, until its message has gone
    error: null,
    otherForm: null, // { contextKey, text, tried }
    watchUntil: 0,
    isShown: false,
  };

  let controller = null;
  let pollTimer = null;
  let pendingFocus = null;
  let selectInput = false;
  const nodeCache = createNodeCache(shell);
  const reuseNode = nodeCache.reuseNode;
  const elapsed = createElapsedTicker(shell, signal);
  const amountOrder = createAmountOrder({ root, nodeCache, groupKey: "p-amounts", latestAmounts: () => drawnThread()?.blocked?.override?.amounts, render: () => render() });

  const isVisible = () => doc.visibilityState !== "hidden";
  const askedMessage = () => state.scope?.message ?? null;
  const subjectRef = () => askedMessage()?.thread ?? state.scope?.thread ?? null;
  const subjectKey = () => `${askedMessage()?.messageId ?? ""}\0${threadKeyOf(subjectRef())}`;
  const pressPrefix = () => `composer:${threadKeyOf(subjectRef())}:`;
  const isRunning = () => askedMessage()?.delivery === "running-turn";
  /** The message that is still in the composer, or null. */
  const keptMessage = () => (isRunning() ? null : askedMessage());

  /** What the choices are about, in the shape of a thread's details: a message's own thread and model, or the held thread. */
  function drawnThread() {
    const message = askedMessage();
    if (message) {
      if (!state.check) return null;
      return {
        thread: threadOf(message.thread),
        model: { "provider-instance": message.providerInstanceId, model: message.model },
        state: "blocked",
        "held-run": null,
        blocked: state.check.blocked,
        readAt: state.check.estimated ? state.check["read-at"] : null,
        isEstimated: state.check.estimated,
      };
    }
    const view = state.threadView;
    // Choices would say that a person's message waits too, and it passes a narrowed gate.
    if (!view?.["held-run"] || !view.blocked || isOnlyNarrowed(view.blocked.reasons)) return null;
    return { ...view, readAt: oldestEstimatedReadAt(view.used), isEstimated: view.used.some((u) => u.estimated) };
  }

  const presses = () => broamStore.getPresses(host, signal).filter((p) => p.scopeKey.startsWith(pressPrefix()));
  const openPress = () => presses().find((p) => p.stage === "open") ?? null;
  const canChoose = () => state.busy === null && !state.transport && presses().length === 0;
  /** Whether the turn of the kept message could be the agent's answer, because Broam took its question or may have. */
  const hasQuestion = () => questionedMessages.has(keptMessage()?.messageId);
  /** Sending the message as it is stays possible while Broam is asked again about a press without an answer. */
  const canSendAsItIs = () => !hasQuestion() && (state.busy === null || presses().some((p) => p.stage === "checking"));

  // ---- Reading from Broam ----

  function schedule() {
    clearTimeout(pollTimer);
    if (signal?.aborted || !isVisible() || !(askedMessage() || state.scope?.isServerThread)) return;
    const isChanging = !askedMessage() && (state.threadView?.state === "answering" || (!drawnThread() && Date.now() < state.watchUntil));
    const isWatched = askedMessage() || state.scope.limitReached || drawnThread();
    const delay = isChanging ? pollAnsweringMs : isWatched ? pollMs : pollFreeMs;
    pollTimer = setTimeout(() => void load(), delay);
    pollTimer?.unref?.();
  }

  function keep(message, result) {
    state.check = result;
    askedAnswers.set(threadKeyOf(message.thread), { messageId: message.messageId, sessionId: broamStore.sessionId, result, at: Date.now() });
  }

  function dismissPresses(isOver) {
    for (const press of presses()) {
      if (press.stage === "open" && isOver(press)) broamStore.dismissPress(press.scopeKey, host, signal);
    }
  }

  async function load() {
    clearTimeout(pollTimer);
    controller?.abort();
    const message = askedMessage();
    const ref = subjectRef();
    // While a press is under way its own answer decides, and the choices are read again after it.
    if (signal?.aborted || !ref || state.busy !== null || !(message || state.scope?.isServerThread)) return;
    const key = subjectKey();
    controller = new AbortController();
    const own = controller;
    const combined = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
    const answer = message
      ? await callBroam(host, "turn.check", checkPayloadOf(message), { signal: combined, viewSignal: signal })
      : await callBroam(host, "thread", { thread: threadOf(ref) }, { signal: combined, viewSignal: signal });
    if (signal?.aborted || own.signal.aborted || answer.kind === "session_changed" || subjectKey() !== key) return;
    if (answer.ok) {
      const synced = broamStore.syncCaller(answer.result.caller, answer.sessionId);
      if (synced.changed) return;
      state.transport = null;
      if (message) keep(message, answer.result);
      else state.threadView = answer.result;
      // Whatever became of a press without an answer, nothing blocks the thread any more.
      if (!drawnThread()?.blocked) dismissPresses((press) => press.action !== "need.ask");
    } else {
      state.transport = { kind: answer.kind, message: answer.kind === "refused" ? answer.refused.message : answer.message };
      if (!message) state.threadView = null;
    }
    render();
    schedule();
  }

  /** Starts over for another message, another thread or another person. */
  function start() {
    controller?.abort();
    clearTimeout(pollTimer);
    const message = askedMessage();
    const stored = askedAnswers.get(threadKeyOf(subjectRef()));
    const isAnswered = message !== null && stored?.messageId === message.messageId && stored.sessionId === broamStore.sessionId;
    state.check = isAnswered ? stored.result : null;
    state.transport = null;
    state.busy = null;
    state.error = null;
    state.otherForm = null;
    amountOrder.reset();
    // A question about another message can no longer be asked.
    dismissPresses((press) => press.payload["message-id"] && press.payload["message-id"] !== message?.messageId);
    render();
    if (isAnswered && Date.now() - stored.at < pollMs) schedule();
    else if (isVisible()) void load();
  }

  // ---- What a press does ----

  /** Sends the kept message, unless the person has moved on from it. */
  async function sendKept(message, model) {
    const result = await host.send({ messageId: message.messageId, ...(model ? { model } : {}) });
    if (signal?.aborted || keptMessage()?.messageId !== message.messageId) return;
    if (!result.ok && result.reason !== "no-message" && result.reason !== "kept") {
      state.error = result.reason === "model-unavailable" ? "T3 Code can’t use that model in this thread." : "T3 Code didn’t take the message.";
    }
  }

  /** Runs one choice: what Broam has to do first, if anything, and then the message, unless it is `null`. */
  async function choose(control, { askBroam = null, model = null, message = keptMessage() } = {}) {
    const wasRunning = isRunning();
    const press = { control };
    /** Another message, thread, person or press has taken its place. */
    const isOver = () => signal?.aborted || state.busy !== press;
    state.busy = press;
    state.error = null;
    controller?.abort();
    render();
    const answer = askBroam ? await askBroam() : { ok: true };
    if (isOver()) return;
    if (answer.ok) {
      state.otherForm = null;
      if (message) await sendKept(message, model);
      // The turn in progress has the message already, so there is nothing left to choose.
      else if (wasRunning) return host.close();
    } else if (answer.kind === "refused") {
      questionedMessages.delete(answer.press.payload["message-id"]);
      state.error = answer.refused.message;
    }
    if (isOver()) return;
    state.busy = null;
    render();
    void load();
  }

  /** A press belongs to the message that it was made for, if any. */
  const pressBroam = (control, name, action, payload, label) =>
    choose(control, {
      askBroam: () => broamStore.startPress({ host, scopeKey: `${pressPrefix()}${name}`, action, payload, label, win: doc.defaultView, signal, meta: { messageId: keptMessage()?.messageId ?? null } }),
    });

  function pressOverride(payload, control) {
    void pressBroam(control, "override", "override.grant", payload, payload.amount === "no-limit" ? "No limit override" : `${pct(payload.amount)} override`);
  }

  function pressAsk(payload) {
    if (payload["message-id"]) questionedMessages.add(payload["message-id"]);
    void pressBroam("ask", "ask", "need.ask", payload, "Ask what it needs");
  }

  /** Settles a press, and sends the message that it was made for when that is still here as it was. */
  function retry(press) {
    if (state.busy !== null) return;
    const kept = keptMessage();
    void choose("retry", { askBroam: () => broamStore.retryPress(press.scopeKey, host, { signal }), message: kept !== null && kept.messageId === press.meta.messageId ? kept : null });
  }

  function dismiss(press) {
    dismissPresses((one) => one === press);
    void load();
  }

  // ---- Rendering ----

  const tile = (key, { className = "", isBusy = false, isOff = false, title = null, ariaExpanded = null, top, bottom = null, mark = null, onclick }) =>
    reuseButton(doc, h, reuseNode, key, {
      className: `p-amount${className}`,
      ariaBusy: isBusy,
      ariaDisabled: isOff,
      ariaExpanded,
      title,
      createChildren: () => [h("b", null, mark?.(), h("span")), h("small")],
      onclick: () => {
        if (!isOff) onclick();
      },
      update: (btn) => {
        const [bold, small] = btn.children;
        const text = bold.lastChild;
        if (text.textContent !== top) text.textContent = top;
        if (small.textContent !== (bottom ?? "")) small.textContent = bottom ?? "";
        small.hidden = !bottom;
        if (Boolean(btn._spin) !== isBusy) {
          btn._spin?.remove();
          btn._spin = isBusy ? createIcon(doc, "loader-circle", "spin") : null;
          if (btn._spin) bold.prepend(btn._spin);
        }
      },
    });

  function sendTile(message, text) {
    return tile(controlIdentityKey("composer-send", { messageId: message.messageId }), {
      className: " p-wait",
      isBusy: state.busy?.control === "send",
      isOff: !canSendAsItIs(),
      top: text,
      onclick: () => void choose("send"),
    });
  }

  function head(iconName, lines, when) {
    const message = askedMessage();
    const text = reuseNode("p-head-text", () => h("div", { tabindex: "-1", "data-focus": "composer-head" }));
    patchWhenChanged(text, JSON.stringify([lines, when]), () => [...lines.map((line) => h("p", null, h("b", null, line))), when ? h("p", { class: "b-dim" }, when) : null]);
    const icon = reuseNode(`p-head-icon:${iconName}`, () => createIcon(doc, iconName, iconName === "circle-check" ? "b-success" : ""));
    const close = message
      ? reuseButton(doc, h, reuseNode, controlIdentityKey("composer-close", { messageId: message.messageId }), {
          className: "b-btn b-ghost b-square p-x",
          ariaLabel: isRunning() ? "Hide" : "Back to the message",
          iconName: "x",
          onclick: () => host.close(),
        })
      : null;
    const row = reuseNode("p-head", () => h("div", { class: "p-head" }));
    patchChildren(row, [icon, text, close]);
    return row;
  }

  const buttonsRow = (...children) => {
    const row = reuseNode("p-buttons", () => h("div", { class: "p-buttons" }));
    patchChildren(row, children);
    return row;
  };

  /** A kept message for which Broam has no choices to give goes as it is, or stays. */
  function renderWithoutChoices(message) {
    const kind = state.transport?.kind ?? null;
    const send = hasQuestion() ? null : sendTile(message, "Send");
    const row = () => (send ? buttonsRow(send) : null);
    if (kind === "unauthenticated") return [head("circle-alert", ["Sign-in ended"], "Not sent."), buttonsRow(send, tile("composer-settings", { className: " p-wait", top: "Open settings", onclick: () => host.openSettings() }))];
    if (kind === "refused") return [head("circle-alert", [state.transport.message], "Not sent."), row()];
    if (kind) return [head("wifi-off", ["Broam can’t be reached"], "Not sent. Budgets may not be applied."), renderPresses(), row()];
    if (!state.check) return [head("gauge", ["Checking the budget"], "Not sent."), row()];
    return [head("circle-check", ["Nothing blocks it now"], "Not sent."), renderPresses(), row()];
  }

  function renderPresses() {
    const open = openPress();
    if (state.busy?.control === "retry" || presses().some((p) => p.stage === "checking")) return renderCheckingPress({ doc, h });
    if (open) return renderOpenPress({ doc, h, reuseNode, prefix: "composer", disabled: state.busy !== null, onRetry: retry, onDismiss: open.payload["message-id"] ? null : dismiss }, open);
    return state.error ? renderRefusal({ doc, h }, state.error) : null;
  }

  /** What the thread's agent said it needs, or what asking it costs. */
  function renderEstimate(drawn, message) {
    const { ask, need, "small-threads": small } = drawn.blocked;
    const line = (content) => {
      const row = reuseNode("p-ask-line", () => h("p", { class: "p-ask", role: "status" }));
      return patchWhenChanged(row, JSON.stringify([need, small]), () => [content()]);
    };
    if (need?.state === "asking") {
      return line(() => [createIcon(doc, "loader-circle", "spin"), h("b", null, "Estimating"), h("span", { class: "b-num", "data-elapsed-since": need.since, "aria-hidden": "true" }, formatElapsedSeconds(need.since))]);
    }
    if (need?.state === "given") {
      return line(() => [h("span", null, h("b", null, `Needs ${round1(need.low)}–${pct(need.high)}: `), need.what), need.how ? h("small", { class: "b-dim" }, need.how) : null]);
    }
    if (need?.state === "none") return line(() => h("span", { class: "b-dim" }, "No estimate"));
    if (!ask) return small === null ? null : line(() => h("span", { class: "b-dim" }, `${small} of 10 threads stay under 1%`));

    const payload = { ...buildAskPayload(drawn), ...(message ? { "message-id": message.messageId } : {}) };
    const askBtn = reuseButton(doc, h, reuseNode, controlIdentityKey("composer-ask", payload, threadPoolIds(drawn)), {
      className: ask["worth-it"] ? "b-btn" : "b-link",
      ariaBusy: state.busy?.control === "ask",
      ariaDisabled: !canChoose(),
      iconName: state.busy?.control === "ask" ? "loader-circle" : null,
      iconCls: "spin",
      text: "Ask what it needs",
      onclick: () => {
        if (canChoose()) pressAsk(payload);
      },
    });
    const used = reuseNode("p-ask-used", () => h("span", { class: "b-dim" }));
    const usedText = `This thread ${pct(ask.used)}${ask["started-threads"] > 0 ? `, ${ask["started-threads"]} started` : ""}`;
    if (used.textContent !== usedText) used.textContent = usedText;
    const cost = reuseNode("p-ask-cost", () => h("small", { class: "b-dim" }));
    if (cost.textContent !== `~${pct(ask.cost)}`) cost.textContent = `~${pct(ask.cost)}`;
    const asks = reuseNode("p-asks", () => h("span", { class: "p-asks" }));
    patchChildren(asks, [askBtn, cost]);
    const row = reuseNode("p-ask-row", () => h("div", { class: "p-ask" }));
    patchChildren(row, [used, asks]);
    return row;
  }

  function renderAnotherProvider(drawn, message) {
    const ap = drawn.blocked["another-provider"];
    if (!ap || isRunning()) return null;
    const model = { providerInstanceId: ap["provider-instance"], model: ap.model };
    // T3 Code could not send the message with a model that it does not have.
    if (message && host.modelName(model) === null) return null;
    const payload = message ? { messageId: message.messageId, model } : buildMovePayload(drawn, ap);
    return tile(controlIdentityKey("composer-move", payload, [ap.pool.id]), {
      className: " p-go",
      isBusy: state.busy?.control === "move",
      isOff: !canChoose(),
      mark: () => createProviderMark(doc, ap.pool.provider, 14),
      top: `Continue with ${ap["provider-name"]}`,
      bottom: `${ap["model-name"]} · ${pct(ap.left)} left`,
      onclick: () => (message ? void choose("move", { model }) : void pressBroam("move", "move", "thread.move", payload, `Continue with ${ap["provider-name"]}`)),
    });
  }

  function renderAmounts(drawn, ctx) {
    const { override: offer, need } = drawn.blocked;
    const high = need?.state === "given" ? round1(need.high) : null;
    const amountTile = (amount, top, bottom, isFirst = false) => {
      const payload = buildOverridePayload(drawn, amount);
      const control = `override:${amount}`;
      return tile(controlIdentityKey("composer-override", payload, ctx.pools), {
        className: isFirst ? " p-first" : "",
        isBusy: state.busy?.control === control,
        isOff: !canChoose(),
        title: amount === "no-limit" ? null : reserveLeavesText(offer["reserve-left"], amount),
        top,
        bottom,
        onclick: () => pressOverride(payload, control),
      });
    };
    const preset = (amount) => amountTile(amount, pct(amount), formatLasts(offer["minutes-for-each-percent"], amount), amount === high);
    const { pinned, appended } = amountOrder.resolve(offer.amounts, ctx.key);
    const group = reuseNode("p-amounts", () => amountOrder.watch(h("div", { class: "p-amounts", role: "group", "aria-label": "Override" })));
    patchChildren(group, [
      ...pinned.map(preset),
      tile(ctx.btnKey, {
        isOff: !canChoose(),
        ariaExpanded: String(state.otherForm !== null),
        top: "Other",
        onclick: () => {
          state.otherForm = state.otherForm ? null : { contextKey: ctx.key, text: "8", tried: false };
          if (state.otherForm) {
            pendingFocus = ctx.inputKey;
            selectInput = true;
          }
          render();
        },
      }),
      amountTile("no-limit", "No limit", `until ${formatShortDay(offer.until)}`),
      ...appended.map(preset),
    ]);
    return group;
  }

  function renderOther(drawn, ctx) {
    const form = state.otherForm;
    if (!form) return null;
    return renderAnotherForm({
      doc,
      h,
      root,
      reuseNode,
      prefix: "composer",
      form,
      drawn,
      offer: drawn.blocked.override,
      ctx,
      label: "Percent of the week",
      isBusy: state.busy?.control === "override:other",
      canSend: canChoose,
      // Kiroshi sends a kept message only for a button that the person pressed themselves.
      isPressOnly: keptMessage() !== null,
      onInput: (text) => {
        form.text = text;
        render();
      },
      onCancel: () => {
        state.otherForm = null;
        pendingFocus = ctx.btnKey;
        render();
      },
      onSubmit: (payload) => pressOverride(payload, "override:other"),
      render,
    });
  }

  function whenLine(drawn, message, isOwnLimit) {
    const at = formatReopens(drawn.blocked.reopens);
    const read = !drawn.isEstimated ? "" : drawn.readAt ? `. Estimated, last read ${formatClockTime(drawn.readAt)}` : ". Estimated";
    if (message?.delivery === "running-turn") return `Message is in the running turn. Next turn: ${at}${read}`;
    const kept = message === null ? "" : message.delivery === "queue" ? "Not queued. " : "Not sent. ";
    const when = at === "" ? "No known time" : `${isOwnLimit ? "Resets" : "Reopens"} ${at}`;
    return `${kept}${when}${isOwnLimit ? ". No override" : ""}${read}`;
  }

  function setFolded(drawn, isFolded) {
    const key = threadKeyOf(subjectRef());
    if (isFolded) foldedRuns.set(key, drawn["held-run"]);
    else foldedRuns.delete(key);
    pendingFocus = isFolded ? controlIdentityKey("composer-options", { run: drawn["held-run"] }) : "composer-head";
    render();
  }

  function renderFolded(drawn) {
    const need = drawn.blocked.need;
    const until = untilOf(drawn.blocked);
    const text = reuseNode("p-fold-text", () => h("p", { class: "p-line" }));
    patchWhenChanged(text, JSON.stringify([drawn.blocked.reopens, need]), () => [
      createIcon(doc, "lock"),
      h("span", null, `Waits${until === null ? ", no known time" : ` ${until}`}`, need?.state === "given" ? h("span", { class: "b-dim" }, ` Needs ${round1(need.low)}–${pct(need.high)}`) : null),
    ]);
    const options = reuseButton(doc, h, reuseNode, controlIdentityKey("composer-options", { run: drawn["held-run"] }), { text: "Options", onclick: () => setFolded(drawn, false) });
    const row = reuseNode("p-row", () => h("div", { class: "p-row" }));
    patchChildren(row, [text, options]);
    return [row];
  }

  function renderChoices(drawn, message) {
    const { blocked } = drawn;
    const kept = keptMessage();
    if (!message && drawn.state === "held" && foldedRuns.get(threadKeyOf(subjectRef())) === drawn["held-run"]) return renderFolded(drawn);
    const isOwnLimit = isProviderLimitBlocked(blocked);
    const ctx = overrideContextOf("composer", drawn);
    if (state.otherForm?.contextKey !== ctx.key || !blocked.override) state.otherForm = null;
    const last = kept
      ? sendTile(kept, kept.delivery === "queue" ? "Queue and wait" : "Send and wait")
      : message || drawn.state === "answering"
        ? null
        : tile(controlIdentityKey("composer-wait", { run: drawn["held-run"] }), { className: " p-wait", isOff: state.busy !== null, top: "Wait", onclick: () => setFolded(drawn, true) });
    // Until it is known what Broam took, the message can only be asked about again. The cross takes it back.
    if (kept && hasQuestion() && state.busy?.control !== "ask") {
      return [head("lock", blocked.reasons.map((r) => r.text), whenLine(drawn, message, isOwnLimit)), renderPresses(), canChoose() ? renderEstimate(drawn, kept) : null];
    }
    const buttons = [renderAnotherProvider(drawn, message), blocked.override ? renderAmounts(drawn, ctx) : null, last].filter(Boolean);
    const reserveLeft = blocked.override?.["reserve-left"];
    const takesAll = blocked.need?.state === "given" && blocked.need.high > reserveLeft ? `. ${pct(blocked.need.high)} takes all of it` : "";
    return [
      head(isOwnLimit ? "gauge" : "lock", blocked.reasons.map((r) => r.text), whenLine(drawn, message, isOwnLimit)),
      renderPresses(),
      isRunning() ? null : renderEstimate(drawn, kept),
      buttons.length > 0 ? buttonsRow(...buttons) : null,
      blocked.override ? renderOther(drawn, ctx) : null,
      blocked.override ? h("p", { class: "p-foot b-dim" }, `From the reserve, ${pct(reserveLeft)} left${takesAll}`) : null,
    ];
  }

  function render() {
    if (signal?.aborted) return;
    nodeCache.beginDraw();
    const savedFocus = captureFocus(root);
    const focusKey = pendingFocus;
    const isSelecting = selectInput;
    pendingFocus = null;
    selectInput = false;

    const message = askedMessage();
    const drawn = drawnThread();
    const kept = keptMessage();
    const content = kept && (state.transport || !drawn?.blocked) ? renderWithoutChoices(kept) : drawn?.blocked && !state.transport ? renderChoices(drawn, message) : [];
    patchChildren(shell, content);
    nodeCache.prune();
    const focused = restoreFocus(root, savedFocus, focusKey, { allowFocusEntry: true });
    if (isSelecting && focused) root.activeElement?.select?.();
    elapsed.sync();

    const isShowing = shell.childElementCount > 0;
    broamStore.setComposerChoices(shell, isShowing ? threadKeyOf(subjectRef()) : null);
    if (message) {
      // Kiroshi shows a message's choices by itself, and takes them away with it.
      state.isShown = false;
      // Nothing blocks the turn after this one any more.
      if (!kept && !isShowing && state.check) host.close();
    } else if (isShowing !== state.isShown) {
      state.isShown = isShowing;
      if (isShowing) host.show({ replacesLimitNotice: true });
      else host.close();
    }
  }

  const unsubStore = broamStore.subscribe(signal, (reason, detail) => {
    if (signal?.aborted) return;
    if (reason === "session") {
      state.threadView = null;
      state.check = null;
      state.busy = null;
      state.otherForm = null;
      if (detail?.callerChanged) return start();
      state.transport = { kind: "unauthenticated", message: null };
      render();
      schedule();
    } else if (reason === "press") {
      render();
    } else if (reason === "change" && !detail?.scopeKey?.startsWith(pressPrefix())) {
      void load();
    }
  });

  const onVisibilityChange = () => {
    if (isVisible()) void load();
    else clearTimeout(pollTimer);
  };
  doc.addEventListener("visibilitychange", onVisibilityChange);

  const dispose = () => {
    unsubSettings();
    unsubStore();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    controller?.abort();
    clearTimeout(pollTimer);
    elapsed.stop();
    broamStore.setComposerChoices(shell, null);
  };
  signal?.addEventListener("abort", dispose, { once: true });

  start();

  return {
    update(nextScope) {
      if (signal?.aborted) return;
      const before = state.scope;
      const key = subjectKey();
      const isSending = askedMessage() !== null && state.busy !== null;
      state.scope = nextScope;
      if (subjectKey() === key) {
        if (nextScope.limitReached !== before.limitReached || nextScope.isServerThread !== before.isServerThread) void load();
        return;
      }
      if (threadKeyOf(before.thread) !== threadKeyOf(nextScope.thread)) state.threadView = null;
      // What was known of the thread is old once a message has gone.
      if (isSending) {
        state.threadView = null;
        state.watchUntil = Date.now() + WATCH_AFTER_SEND_MS;
      }
      start();
    },
    dispose,
  };
}
