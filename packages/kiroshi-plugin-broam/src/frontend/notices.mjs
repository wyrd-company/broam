// What needs a person: the one reading of `notifications` that the icon's dot, the tab's count and the page share,
// and the dot itself, which Kiroshi runs for as long as T3 Code is open, also while the page is closed.
import { broamStore, callBroam } from "./api.mjs";

const NOTICES_INTERVAL_MS = 60_000;
/** How often it looks whether the last question is that old. */
const NOTICES_CHECK_MS = 5_000;

/** The latest answer of this session, when somebody asked last and what came of that, and how the dot that is watching asks. */
const notices = { result: null, session: -1, askedAt: -Infinity, outcome: null, ask: null };

export const knownNotices = () => (notices.session === broamStore.sessionId ? notices.result : null);
export const noticeCount = ({ notifications, more }) => notifications.length + more;
export const isWatchingNotices = () => notices.ask !== null;
/** One that got no answer counts too, so that no window asks more often while Broam is away. */
const isNoticeDue = () => Date.now() - notices.askedAt >= NOTICES_INTERVAL_MS;

/** Asks, and tells everybody in this window what came of it: an answer, or why there is none. */
async function askNotices(host, options) {
  Object.assign(notices, { askedAt: Date.now(), outcome: null });
  const answer = await callBroam(host, "notifications", {}, options);
  if (answer.kind === "cancelled" || answer.kind === "session_changed") return answer;
  if (answer.ok) {
    if (broamStore.syncCaller(answer.result.caller, answer.sessionId).changed) return { ok: false, kind: "session_changed" };
    Object.assign(notices, { result: answer.result, session: answer.sessionId });
  }
  notices.outcome = answer;
  broamStore.notify("notices", answer);
  return answer;
}

/** What came of a question of the last minute, or else of one that is under way or begins now. `again` asks anew in any case. */
export async function readNotices(host, options, { again = false } = {}) {
  if (!again && notices.outcome?.sessionId === broamStore.sessionId && !isNoticeDue()) return notices.outcome;
  return notices.ask ? notices.ask(again) : askNotices(host, options);
}

/** What the icon says: the one thing, or how many there are. */
export function noticeWords(result) {
  const count = noticeCount(result);
  return count === 1 && result.notifications.length === 1 ? result.notifications[0].text : `${count} things need you`;
}

/**
 * Keeps the dot as the latest answer has it, and asks for the open page too. It asks once a minute while the window can
 * be seen. Only a change that was made in this window, and another person who signs in, make it ask at once. An answer
 * that does not come says nothing, so the dot stays as it was.
 */
export function observeDot(context) {
  const { setDot, signal } = context;
  const doc = globalThis.document;
  let reading = null;

  const ask = (again) => {
    if (reading && !again) return reading.answer;
    reading?.controller.abort();
    const own = (reading = { controller: new AbortController() });
    own.answer = askNotices(context, { signal: own.controller.signal, viewSignal: signal }).finally(() => {
      if (reading === own) reading = null;
    });
    return own.answer;
  };
  const askWhenDue = () => {
    if (doc?.visibilityState !== "hidden" && isNoticeDue()) void ask(false);
  };
  const show = (result) => (noticeCount(result) > 0 ? setDot(true, noticeWords(result)) : setDot(false));

  notices.ask = ask;
  broamStore.subscribeHost(context, signal);
  broamStore.subscribe(signal, (reason, detail) => {
    if (reason === "notices") {
      if (detail.ok) show(detail.result);
      // Broam is not connected here any more, or nobody is signed in. Nothing else that goes wrong says anything of the entries.
      else if (detail.kind === "denied" || detail.kind === "unauthenticated") setDot(false);
    } else if (reason === "session") {
      setDot(false);
      if (detail?.callerChanged) void ask(true);
    } else if (reason === "change" && !detail?.scopeKey?.startsWith("thread:")) void ask(true);
  });
  doc?.addEventListener("visibilitychange", askWhenDue, { signal });
  const timer = setInterval(askWhenDue, NOTICES_CHECK_MS);
  signal.addEventListener("abort", () => {
    if (notices.ask === ask) notices.ask = null;
    clearInterval(timer);
    reading?.controller.abort();
  }, { once: true });
  if (knownNotices()) show(knownNotices());
  // Not awaited: Kiroshi gives up a dot whose first answer takes long.
  askWhenDue();
}
