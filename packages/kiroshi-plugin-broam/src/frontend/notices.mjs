// What needs a person: the one reading of `notifications` that the icon's dot, the tab's count and the page share,
// and the dot itself, which Kiroshi runs for as long as T3 Code is open, also while the page is closed.
import { broamStore, callBroam } from "./api.mjs";

const NOTICES_INTERVAL_MS = 60_000;
/** How often it looks whether the answer is that old. The page reads too, so a timer of a minute would miss its turn. */
const NOTICES_CHECK_MS = 5_000;

/** The latest answer of this session, when it came, and how many dots are watching. Of two reads, the one that began later counts. */
const notices = { result: null, readAt: 0, session: -1, asked: 0, answered: 0, watchers: 0 };

export const knownNotices = () => (notices.session === broamStore.sessionId ? notices.result : null);
export const noticeCount = ({ notifications, more }) => notifications.length + more;
export const isWatchingNotices = () => notices.watchers > 0;

/** Begins a read. What it gives takes the answer, unless a later read was faster. */
export function beginNotices() {
  const turn = (notices.asked += 1);
  return (result, sessionId) => {
    if (turn < notices.answered || sessionId !== broamStore.sessionId) return;
    Object.assign(notices, { result, readAt: Date.now(), session: sessionId, answered: turn });
    broamStore.notify("notices");
  };
}

export async function readNotices(host, options) {
  const take = beginNotices();
  const answer = await callBroam(host, "notifications", {}, options);
  if (!answer.ok) return answer;
  if (broamStore.syncCaller(answer.result.caller, answer.sessionId).changed) return { ok: false, kind: "session_changed" };
  take(answer.result, answer.sessionId);
  return answer;
}

/** What the icon says: the one thing, or how many there are. */
export function noticeWords(result) {
  const count = noticeCount(result);
  return count === 1 && result.notifications.length === 1 ? result.notifications[0].text : `${count} things need you`;
}

/**
 * Keeps the dot as the latest answer has it. It asks once a minute while the window can be seen, when the window is
 * seen again, when Kiroshi's connection is back and after a change that was made in this window. An answer that
 * does not come says nothing, so the dot stays as it was.
 */
export function observeDot(context) {
  const { setDot, signal } = context;
  const doc = globalThis.document;
  const isSeen = () => doc?.visibilityState !== "hidden";
  let reading = null;

  const read = async () => {
    reading?.abort();
    const own = (reading = new AbortController());
    const answer = await readNotices(context, { signal: own.signal, viewSignal: signal });
    if (own.signal.aborted || signal.aborted) return;
    reading = null;
    // Broam is not connected here any more, or nobody is signed in. Nothing else that goes wrong says anything of the entries.
    if (answer.kind === "denied" || answer.kind === "unauthenticated") setDot(false);
  };
  const readWhenDue = () => {
    if (isSeen() && !reading && Date.now() - notices.readAt >= NOTICES_INTERVAL_MS) void read();
  };

  const show = (result) => (noticeCount(result) > 0 ? setDot(true, noticeWords(result)) : setDot(false));

  notices.watchers += 1;
  broamStore.subscribeHost(context, signal);
  broamStore.subscribe(signal, (reason, detail) => {
    if (reason === "notices") show(notices.result);
    else if (reason === "session") {
      setDot(false);
      if (detail?.callerChanged) void read();
    } else if (reason === "change" && !detail?.scopeKey?.startsWith("thread:")) void read();
  });
  context.onDataChange?.({ owner: "team" }, () => void (isSeen() && read()));
  doc?.addEventListener("visibilitychange", readWhenDue, { signal });
  const timer = setInterval(readWhenDue, NOTICES_CHECK_MS);
  signal.addEventListener("abort", () => {
    notices.watchers -= 1;
    clearInterval(timer);
    reading?.abort();
  }, { once: true });
  // Not awaited: Kiroshi gives up a dot whose first answer takes long.
  if (knownNotices()) show(knownNotices());
  readWhenDue();
}
