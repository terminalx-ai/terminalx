import { emit, listen } from "@tauri-apps/api/event";
import { clearedDrafts, getDraft, setDraft, subscribeDrafts } from "./drafts";
import { getSessionStore, subscribeSessionStore } from "./sessions";

/**
 * Unsent text follows between the app's windows: typed in one, it stands in the other a moment later, and sent from
 * one it is gone in both. A window tells only of what was typed or sent in it, never of what it was told, and takes a
 * text over only where exactly the text before it still stands. So nothing typed is ever replaced: two different texts
 * for one chat both stay where they were typed, until both are empty again. A window that opens shows what was saved
 * last, and is asked nothing and told nothing for it.
 *
 * Only for chats on this computer, as its own list has them. A cloud chat, or one on a paired computer, is open in the
 * main window alone, and its text belongs to whoever is signed in: it never leaves its window.
 */
const EVENT = "chat-drafts-told";
export interface Told {
  from: string;
  id: number;
  tabId: string;
  text: string;
  /** What stood there before, in the window it was typed in and in those that follow it. */
  before: string;
  /** Said once more, now that it is saved: a window that was just opening may have missed it and read what was saved before. */
  again?: boolean;
  /** With `again`: nothing is saved of the chat any more. */
  emptied?: boolean;
}

const here = `${Date.now()}-${Math.random()}`;
let told = 0;
/** By chat, the text this window and those that follow it last had in common. */
const both = new Map<string, string>();
/** Typed in a chat just made, which the list here does not have yet. */
const early = new Set<string>();
/** By chat, what was told and is not saved yet. */
const unsaved = new Map<string, Told[]>();
/** Heard while this window reads what was saved, or of a chat its list does not have yet: looked at after that. */
let waiting: Told[] = [];
let reading = true;
/** Taken over, and to be heard once more: it must not come back if it was sent from here meanwhile. */
const taken = new Set<string>();
/** One after the other: a text must not overtake the one before it. */
let telling: Promise<unknown> = Promise.resolve();

const isHere = (tabId: string) => getSessionStore().sessions.some((session) => session.tabs.some((tab) => tab.id === tabId));

function tell(what: Told) {
  // No other window to tell where there is no app around the page.
  telling = telling.then(() => emit(EVENT, what)).catch(() => {});
}

/** Tell the other windows what stands in a chat now. */
export function shareDraft(tabId: string) {
  const text = getDraft(tabId);
  const before = both.get(tabId) ?? "";
  if (text === before) return;
  if (!isHere(tabId)) {
    early.add(tabId);
    return;
  }
  both.set(tabId, text);
  const what: Told = { from: here, id: ++told, tabId, text, before };
  unsaved.set(tabId, [...(unsaved.get(tabId) ?? []), what]);
  tell(what);
}

/** What was told of a chat up to now. To be called as its text is saved, and the result handed over once it is. */
export function toldOf(tabId: string): Told[] {
  return unsaved.get(tabId) ?? [];
}

export function toldIsSaved(tabId: string, saved: Told[]) {
  // One save can end while the next, which holds the same and more, is under way: nothing is said once more twice.
  saved = saved.filter((what) => toldOf(tabId).includes(what));
  if (!saved.length) return;
  const left = toldOf(tabId).filter((what) => !saved.includes(what));
  if (left.length) unsaved.set(tabId, left);
  else unsaved.delete(tabId);
  // The last of them is what was saved.
  saved.forEach((what, at) => tell({ ...what, again: true, ...(at === saved.length - 1 && !what.text ? { emptied: true } : {}) }));
}

/** `save`: nothing is saved of the chat any more, and a text still stands here. */
function hear(what: Told, save?: (tabId: string) => void) {
  const { from, id, tabId, text, before, again } = what;
  if (from === here) return;
  const name = `${from} ${id}`;
  if (again && taken.delete(name)) return;
  // While this window opens its list is empty yet, and the teller has looked into its own.
  if (reading || (getSessionStore().loaded && !isHere(tabId))) {
    waiting.push(what);
    return;
  }
  const own = getDraft(tabId);
  if (own === text || own === before) {
    if (!again) taken.add(name);
    // The same was typed here, or sent: those that follow this window have not been told of it yet.
    if (own === text) return shareDraft(tabId);
    both.set(tabId, text);
    setDraft(tabId, text, "told");
  } else if (what.emptied) save?.(tabId);
}

/** What is said from now on waits until what was saved has been read. */
export function holdTold() {
  reading = true;
}

let lookAtWaiting = () => {};
export function savedIsRead() {
  reading = false;
  lookAtWaiting();
}

/** Listen to the other windows. To be called before what was saved is read, so that nothing said meanwhile is missed. `save` also tells. */
export async function listenForDrafts(save: (tabId: string) => void): Promise<void> {
  lookAtWaiting = () => {
    const heard = waiting;
    waiting = [];
    // More may have been saved since: nothing is saved again for what is heard late.
    for (const what of heard) hear(what);
  };
  subscribeDrafts((tabId, text, from) => {
    if (from === "kept") both.set(tabId, text);
  });
  clearedDrafts((tabId) => {
    both.delete(tabId);
    early.delete(tabId);
    unsaved.delete(tabId);
    waiting = waiting.filter((what) => what.tabId !== tabId);
  });
  let listed = getSessionStore().sessions;
  subscribeSessionStore(() => {
    const { sessions } = getSessionStore();
    if (sessions === listed) return;
    listed = sessions;
    // What was heard first: a text typed here early may have been sent from another window since.
    if (waiting.length) lookAtWaiting();
    for (const tabId of early) if (isHere(tabId)) { early.delete(tabId); save(tabId); }
  });
  await listen<Told>(EVENT, ({ payload }) => hear(payload, save)).catch(() => {});
}
