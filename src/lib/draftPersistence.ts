import { invoke } from "@tauri-apps/api/core";
import { getDraft, setDraft, subscribeDrafts } from "./drafts";
import { holdTold, listenForDrafts, savedIsRead, shareDraft, toldIsSaved, toldOf } from "./draftSharing";
import { dismissErrorKey, showError } from "./errorToasts";

const SAVE_AFTER_MS = 400;
/** A save that failed is tried again after this long, while the text is still unsaved. */
const RETRY_AFTER_MS = 5_000;
/** Failed saves in a row before the person is told, so one passing hiccup says nothing. */
const TELL_AFTER = 2;
const SAVE_KEY = "draft-save";
const LOAD_KEY = "draft-load";
const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let restoring = false;
let started = false;
let failures = 0;

function schedule(ms: number) {
  timer ??= setTimeout(flush, ms);
}

function flush() {
  if (timer) clearTimeout(timer);
  timer = null;
  const tabs = [...pending];
  pending.clear();
  for (const tabId of tabs) {
    shareDraft(tabId);
    const told = toldOf(tabId);
    void invoke("composer_draft_save", { tabId, text: getDraft(tabId) }).then(() => { saved(); toldIsSaved(tabId, told); }, () => unsaved(tabId));
  }
}

function saved() {
  if (failures === 0) return;
  failures = 0;
  dismissErrorKey(SAVE_KEY);
}

/** Kept to save again: the text it saves is whatever the tab holds then. */
function unsaved(tabId: string) {
  pending.add(tabId);
  failures += 1;
  schedule(RETRY_AFTER_MS);
  if (failures === TELL_AFTER) {
    showError("Couldn’t save your unsent text. It stays in this window and is tried again; copy it somewhere safe before you quit TerminalX", undefined, {
      key: SAVE_KEY,
      tone: "warning",
      actions: [{ label: "Try again", icon: "retry", primary: true, run: flush }],
    });
  }
}

async function restore() {
  holdTold();
  try {
    const saved = await invoke<Record<string, string>>("composer_drafts_load");
    dismissErrorKey(LOAD_KEY);
    restoring = true;
    for (const [tabId, text] of Object.entries(saved)) {
      if (!getDraft(tabId) && !pending.has(tabId)) setDraft(tabId, text, "kept");
    }
  } catch (cause) {
    // Drafts then last as long as this window, as they did before; the person is told, and may read them again.
    showError("Couldn’t bring back unsent text from last time", cause, {
      key: LOAD_KEY,
      tone: "warning",
      actions: [{ label: "Try again", icon: "retry", primary: true, run: () => void restore() }],
    });
  } finally {
    restoring = false;
    savedIsRead();
  }
}

/** Keep local tabs' unsent text across a restart. What is already typed always wins. */
export async function startDraftPersistence() {
  if (started) return;
  started = true;
  subscribeDrafts((tabId, text, from) => {
    // The window it was typed in saves it. What was only begun here and taken back is not to be saved over that;
    // what was sent from here is still to be taken off the disk.
    if (from === "told" && !toldOf(tabId).length) pending.delete(tabId);
    if (restoring || from === "told") return;
    pending.add(tabId);
    schedule(SAVE_AFTER_MS);
    // Sent, most often: it must not stand in another window a moment longer, where it could be sent again.
    if (!text) shareDraft(tabId);
  });
  // Closing the window gives a page no time to wait on a save, so the pending text is handed over the moment
  // the page is hidden or loses focus, as well as when it is torn down.
  window.addEventListener("pagehide", flush);
  window.addEventListener("blur", flush);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
  await listenForDrafts((tabId) => {
    pending.add(tabId);
    flush();
  });
  await restore();
}
