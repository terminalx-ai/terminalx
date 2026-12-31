import { GOES_ON_GRACE_MS, GOES_ON_KNOWN_MS, goesOnByItself } from "@terminalx/portable/goesOn";
import { getSessions, subscribeSessions } from "@/lib/sessions";

/**
 * A chat whose turn was cut off waits, as one that asks something does. But it
 * may go on by itself a few seconds later, and then it needs nobody. When is
 * known just after its state changed, so what a window has to say about it is
 * held for a moment, and then for as long as the chat goes on by itself. It
 * is said once the chat gives up, was told not to go on, or let its time pass.
 */
const UNTIL_KNOWN_MS = GOES_ON_KNOWN_MS;
/** A message of the person's own takes the time away just before the chat works again. */
const UNTIL_AT_WORK_MS = 1_000;

interface Held { say: () => void; timer: ReturnType<typeof setTimeout>; goesOn: boolean }

const held = new Map<string, Held>();
const keyOf = (sessionId: string, tabId: string) => `${sessionId}\0${tabId}`;
let watching = false;

function tabOf(key: string) {
  const [sessionId, tabId] = key.split("\0");
  return getSessions().sessions.find((session) => session.id === sessionId)?.tabs.find((tab) => tab.id === tabId);
}

function letGo(key: string) {
  const one = held.get(key);
  if (one) clearTimeout(one.timer);
  held.delete(key);
}

function look(key: string) {
  const one = held.get(key);
  if (!one) return;
  const tab = tabOf(key);
  if (tab && goesOnByItself(tab)) return waitUntil(key, one, tab.goesOnAt!);
  letGo(key);
  // Rather one call too many than none: also for a tab that is not known here any more.
  if (!tab || tab.status === "waiting") one.say();
}

function waitUntil(key: string, one: Held, goesOnAt: number) {
  clearTimeout(one.timer);
  one.goesOn = true;
  one.timer = setTimeout(() => look(key), Math.max(0, goesOnAt + GOES_ON_GRACE_MS - Date.now()));
}

function watch() {
  if (watching) return;
  watching = true;
  subscribeSessions(() => {
    for (const [key, one] of held) {
      const tab = tabOf(key);
      const goesOn = !!tab && goesOnByItself(tab);
      if (goesOn) waitUntil(key, one, tab.goesOnAt!);
      else if (one.goesOn) {
        one.goesOn = false;
        clearTimeout(one.timer);
        one.timer = setTimeout(() => look(key), UNTIL_AT_WORK_MS);
      }
    }
  });
}

/** Call `say` unless the chat goes on by itself; then only when it does not after all. */
export function unlessItGoesOn(sessionId: string, tabId: string, say: () => void) {
  watch();
  const key = keyOf(sessionId, tabId);
  letGo(key);
  held.set(key, { say, goesOn: false, timer: setTimeout(() => look(key), UNTIL_KNOWN_MS) });
}

/** The chat does not wait any more: nothing is left to say. */
export function noLongerWaits(sessionId: string, tabId: string) { letGo(keyOf(sessionId, tabId)); }

const untilKnown = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * For a chat of another computer or a cloud workspace, whose rows tell by themselves when it goes on: it says that it
 * waits a moment before it says when it goes on, or that it failed. `say` is called once that is known, and looks then
 * what there is to say.
 */
export function onceKnown(key: string, say: () => void) {
  clearTimeout(untilKnown.get(key));
  untilKnown.set(key, setTimeout(() => {
    untilKnown.delete(key);
    say();
  }, UNTIL_KNOWN_MS));
}
