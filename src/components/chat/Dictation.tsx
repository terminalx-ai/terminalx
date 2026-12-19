import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { DictationContext } from "@/lib/dictationContext";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, Mic, MicOff, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { bindingKind, joinKeycaps, keycaps, useKeymap } from "@/lib/shortcuts";
import { useHeldShortcut, useShortcut, useShortcutKeys } from "@/lib/hotkeys";
import { cancelDictation, clearDictationError, dictationAvailable, formatDictationElapsed, startDictation, stopDictation, useDictation, type DictationState } from "@/lib/dictation";
import { anchorAt, insertSpoken, spokenSince, formattedSince, joinSpoken, correctedSegment, type DictationPart, type DictationAnchor } from "@/lib/dictationText";
import { useTranscriptionInput } from "@/lib/transcriptionInput";

/**
 * The mic, shared by the two composers: the one inside a session and the one
 * that starts a session. Dictation is a single global recogniser, so a composer
 * only needs a target to recognise its own text coming back.
 */

/** Dictation target for the new-session composer, which has no tab yet. */
export const NEW_SESSION_TARGET = "new-session";

const PRIVACY_SETTINGS_URLS = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  speechRecognition: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
} as const;

export interface Dictation {
  state: DictationState;
  /** This composer is the one currently dictating. */
  dictating: boolean;
  /** null until the check comes back; false hides the mic. */
  available: boolean | null;
  toggle: () => void;
  /** Open the mic for this composer; false when a dictation is already going. `held` is a key being held to talk. */
  start: (opts?: { held?: boolean }) => boolean;
  stop: () => void;
  /** Abort active dictation and discard the in-flight spoken segment. */
  cancel: () => void;
  /** This dictation runs while a key or pointer is held, and stops when released. */
  held: boolean;
  /** Snapshot learning at send initiation; call the returned receipt only on success. */
  prepareSend: (text: string) => () => void;
}

/** How many drafts on their way back to the composer are remembered, so that a draft which lags cannot grow the list for ever. */
const EXPECTED_DRAFTS = 8;

/**
 * Measure the bottom Y offset (in px from the top of the textarea's content)
 * of the text before the caret when dictating into the middle of an overflowing
 * `<textarea>`. Returns `null` in environments without layout (e.g. jsdom).
 */
function measureTextareaCaretBottom(el: HTMLTextAreaElement, beforeCaret: string): number | null {
  if (typeof document === "undefined" || !document.body || typeof getComputedStyle !== "function") return null;
  const width = el.clientWidth;
  if (width <= 0) return null;
  const style = getComputedStyle(el);
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "fixed";
  mirror.style.top = "-99999px";
  mirror.style.left = "-99999px";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.boxSizing = "border-box";
  mirror.style.width = `${width}px`;
  mirror.style.paddingTop = style.paddingTop;
  mirror.style.paddingRight = style.paddingRight;
  mirror.style.paddingBottom = "0px";
  mirror.style.paddingLeft = style.paddingLeft;
  mirror.style.font = style.font;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.textIndent = style.textIndent;
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.wordBreak = style.wordBreak;
  mirror.textContent = beforeCaret + "\u200b";
  document.body.appendChild(mirror);
  try {
    const height = mirror.scrollHeight;
    return height > 0 ? height : null;
  } finally {
    mirror.remove();
  }
}

/**
 * Keep the dictated caret visible inside a scrollable `<textarea>`.
 * Programmatic `.value` updates + `setSelectionRange` do not auto-scroll a
 * textarea in WebKit (especially when unfocused after clicking the mic), so
 * long dictations in fixed-height fields like New Session otherwise disappear
 * below the fold.
 */
function scrollFieldToCaret(el: HTMLTextAreaElement, pos: number, value: string): void {
  // RichComposerEditor exposes a textarea-compatible facade without scrollTop/scrollHeight;
  // its `setSelectionRange` scrolls CodeMirror via `scrollIntoView: true`.
  if (typeof el.scrollTop !== "number" || typeof el.scrollHeight !== "number") return;
  if (pos >= value.length) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  const clientHeight = el.clientHeight;
  if (clientHeight <= 0 || el.scrollHeight <= clientHeight) return;
  const caretBottom = measureTextareaCaretBottom(el, value.slice(0, pos));
  if (caretBottom == null) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  const lineHeight = parseFloat(style?.lineHeight ?? "") || 24;
  const caretTop = Math.max(0, caretBottom - lineHeight);
  if (caretBottom > el.scrollTop + clientHeight) {
    el.scrollTop = caretBottom - clientHeight + Math.round(lineHeight * 0.25);
  } else if (caretTop < el.scrollTop) {
    el.scrollTop = caretTop;
  }
}

/**
 * Dictate into a draft. Where the caret sits when the mic opens is where the
 * words go: the draft is split there and both halves are kept as they are, so
 * nothing the reader typed is ever overwritten. The store folds the results
 * together (see `@/lib/dictationText`) and publishes everything heard so far,
 * and this hook rebuilds the whole draft from that on every change. No draft is
 * ever built from the one before it, so a render that is dropped, coalesced or
 * late costs a moment rather than a phrase.
 *
 * `field` is the textarea the draft belongs to: watched for where the reader
 * leaves the caret and for what they change, and moved to the end of the
 * dictated words as they arrive.
 *
 * The reader's edit always wins (#428). Whatever they type, delete, cut, paste
 * or undo in the field while the mic is open becomes their text: the draft is
 * split again at their caret, everything heard so far is theirs to keep or to
 * have deleted, and only what is said afterwards is added. That is the same
 * whether the mic was toggled on or a key is held to talk. An edit is known
 * from the field saying so, never from what the draft then reads: deleting the
 * dictated words leaves the very draft there was before them, and deleting the
 * last word leaves one this hook wrote a moment earlier.
 *
 * The hook owns the draft only while its dictation runs. Once the mic has
 * closed and the last words are in, the draft is the reader's alone again.
 */
export function useDictationInto(target: string, draft: string, onDraftChange: (v: string) => void, field?: RefObject<HTMLTextAreaElement | null>, context?: () => DictationContext): Dictation {
  const state = useDictation();
  const source = useRef(context);
  source.current = context;
  const learning = useRef<{ before: string; after: string; spoken: string; request: DictationContext; consumed?: boolean } | null>(null);
  const learnable = useRef(true);
  const request = useRef<DictationContext | null>(null);
  const dictating = state.target === target && state.phase !== "idle";
  const [available, setAvailable] = useState<boolean | null>(() => state.available);
  useEffect(() => {
    void dictationAvailable().then(setAvailable);
  }, []);

  // The draft split where the words go, and what had been heard when it was
  // last split: nothing when the mic opened, and everything so far once the
  // reader has edited the draft, since those words are then part of their text.
  const anchor = useRef<DictationAnchor>({ before: "", after: "" });
  const rollback = useRef<{ draft: string; start: number; end: number } | null>(null);
  const editedMidDictation = useRef(false);
  const taken = useRef("");
  const takenRaw = useRef("");
  const takenParts = useRef(new Map<number, string>());
  // The dictation this composer is following, and whether it has ended.
  const session = useRef<number | null>(null);
  const over = useRef(false);
  // The draft as this hook last saw it, and the ones on their way back to it:
  // what it wrote itself and what the reader left in the field. A draft that
  // changes to anything else was changed by the composer (a message sent, a
  // file mentioned), and is taken as it stands.
  const seen = useRef(draft);
  const expected = useRef<string[]>([]);
  // The last draft written, and where the caret should end up once it comes back round.
  const last = useRef<string | null>(null);
  const caret = useRef<number | null>(null);
  const current = useRef(draft);
  current.current = draft;
  const change = useRef(onDraftChange);
  change.current = onDraftChange;
  const heard = useRef(state);
  heard.current = state;

  /** Split `text` at a caret (or around a selection) and take `said` as already part of it. */
  const split = useCallback((text: string, start: number, end: number, said: string, raw = said, parts?: readonly DictationPart[]) => {
    anchor.current = anchorAt(text, start, end);
    taken.current = said;
    takenRaw.current = raw;
    takenParts.current = new Map(parts?.map(part => [part.id, part.raw] as const));
    expected.current = [];
    last.current = null;
    caret.current = null;
  }, []);

  // The caret as the reader last left it. Clicking the mic takes the focus out
  // of the field, so where they meant to dictate has to be remembered before
  // then rather than read back afterwards.
  const mark = useRef<{ value: string; start: number; end: number } | null>(null);
  useEffect(() => {
    const el = field?.current;
    if (!el) return;
    const remember = () => {
      if (document.activeElement !== el && !el.contains?.(document.activeElement)) return;
      mark.current = { value: el.value, start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length };
    };
    // The field only says this when the reader changed it themselves; a draft
    // written from here does not. The field is read as they left it, before the
    // draft has come round. Undo can leave what it restored selected, and the
    // words that follow must not replace that, so they go after it.
    const edited = () => {
      remember();
      if (session.current !== heard.current.session || over.current) return;
      // An edit while results are still settling has uncertain provenance.
      editedMidDictation.current = true;
      learnable.current = false;
      learning.current = null;
      const at = el.selectionEnd ?? el.value.length;
      split(el.value, at, at, heard.current.text, heard.current.raw, heard.current.parts);
      expected.current = [el.value];
    };
    const events = ["keyup", "mouseup", "select"] as const;
    for (const e of events) el.addEventListener(e, remember);
    el.addEventListener("input", edited);
    return () => {
      for (const e of events) el.removeEventListener(e, remember);
      el.removeEventListener("input", edited);
    };
  }, [field, split]);

  /** Start the words at the reader's caret in the draft as it stands, keeping `said` as their text. */
  const reanchor = useCallback(
    (said: string, raw = said, parts?: readonly DictationPart[]) => {
      const text = current.current;
      // Where the reader last had the caret, if that is still their draft. A
      // field they never put it in reports it at the very start, which is the
      // one place dictated words must not go, so that is not taken for an
      // answer: without a caret of their own the words go on the end.
      const m = mark.current;
      const at = m && m.value === text ? { start: m.start, end: m.end } : { start: text.length, end: text.length };
      split(text, at.start, at.end, said, raw, parts);
      seen.current = text;
    },
    [split],
  );

  const write = useCallback((spoken: string) => {
    const next = insertSpoken(anchor.current, spoken);
    last.current = next.text;
    if (learnable.current && request.current && spoken) {
      const end = next.caret;
      learning.current = { before: next.text.slice(0, end - spoken.length), after: next.text.slice(end), spoken, request: request.current };
    }
    if (next.text === current.current) return;
    caret.current = next.caret;
    if (expected.current[expected.current.length - 1] !== next.text) expected.current = [...expected.current.slice(1 - EXPECTED_DRAFTS), next.text];
    change.current(next.text);
  }, []);

  useEffect(() => {
    if (session.current !== state.session) {
      // A composer that came back mid-dictation adopts the one that is running
      // rather than sitting the rest of it out.
      if (!dictating || session.current != null) return;
      session.current = state.session;
      over.current = false;
      reanchor(state.text, state.raw, state.parts);
      return;
    }
    // Its dictation has ended: whatever happens to the draft now is not this hook's to answer.
    if (over.current) return;
    if (draft !== seen.current) {
      seen.current = draft;
      const at = expected.current.indexOf(draft);
      if (at < 0) {
        editedMidDictation.current = true;
        learnable.current = false;
        learning.current = null;
        reanchor(state.text, state.raw, state.parts);
      }
      else expected.current = expected.current.slice(at + 1);
    }
    // What is left is what the reader has not already got.
    let spoken: string;
    if (state.parts != null && state.raw != null) {
      // Never align across a boundary the reducer already knows. A fresh part
      // has no owned raw prefix, even if both adjacent parts are transformed.
      spoken = "";
      taken.current = "";
      takenRaw.current = "";
      for (const part of state.parts) {
        const since = formattedSince(takenParts.current.get(part.id) ?? "", part.raw, part.text);
        takenParts.current.set(part.id, since.taken);
        taken.current = joinSpoken(taken.current, since.formattedTaken);
        takenRaw.current = joinSpoken(takenRaw.current, since.taken);
        spoken = joinSpoken(spoken, since.spoken);
      }
    } else if (state.raw != null) {
      const since = formattedSince(takenRaw.current, state.raw, state.text);
      takenRaw.current = since.taken;
      taken.current = since.formattedTaken;
      spoken = since.spoken;
    } else {
      const since = spokenSince(taken.current, state.text);
      taken.current = since.taken;
      takenRaw.current = since.taken;
      spoken = since.spoken;
      // Preserve display-only insertion semantics, but keep each known part's
      // owned prefix current for a later result that supplies raw metadata.
      for (const part of state.parts ?? []) {
        const owned = takenParts.current.get(part.id);
        if (owned != null) takenParts.current.set(part.id, spokenSince(owned, part.raw).taken);
      }
    }
    // Nothing is written until there is something to say, so a selection the
    // mic opened on is not removed by silence. After that even nothing is
    // written: words the recogniser took back must leave the draft too.
    if (spoken || last.current != null) write(spoken);
    if (state.phase === "idle") over.current = true;
  }, [state.text, state.raw, state.parts, state.session, state.phase, draft, dictating, reanchor, write]);

  // Put the caret back after the words once the draft has come round again,
  // and scroll the field so newly dictated text stays visible.
  useLayoutEffect(() => {
    const el = field?.current;
    const pos = caret.current;
    if (!el || pos == null || draft !== last.current) return;
    caret.current = null;
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      /* the field would not take the caret; the text is what matters */
    }
    scrollFieldToCaret(el, pos, draft);
  }, [draft, field]);

  // Clicking the mic took the focus out of the field; give it back at the end.
  const done = session.current === state.session && state.phase === "idle";
  useEffect(() => {
    if (!done) return;
    field?.current?.focus();
  }, [done, field]);

  const [held, setHeld] = useState(false);
  const start = useCallback(
    (opts?: { held?: boolean }) => {
      const prepared = source.current?.();
      const id = prepared ? startDictation(target, prepared) : startDictation(target);
      if (id == null) return false;
      request.current = prepared?.learn && !prepared.sensitive && !prepared.remote ? prepared : null;
      learning.current = null;
      learnable.current = true;
      session.current = id;
      over.current = false;
      setHeld(!!opts?.held);
      const text = current.current;
      const m = mark.current;
      const at = m && m.value === text ? { start: m.start, end: m.end } : { start: text.length, end: text.length };
      rollback.current = { draft: text, start: at.start, end: at.end };
      editedMidDictation.current = false;
      reanchor("");
      return true;
    },
    [target, reanchor],
  );
  const stop = useCallback(() => void stopDictation(), []);
  const cancel = useCallback(() => {
    if (!dictating) return;
    over.current = true;
    learnable.current = false;
    learning.current = null;
    setHeld(false);
    const restored = !editedMidDictation.current && rollback.current
      ? rollback.current
      : (() => {
          const base = insertSpoken(anchor.current, "");
          return { draft: base.text, start: base.caret, end: base.caret };
        })();
    rollback.current = null;
    editedMidDictation.current = false;
    last.current = restored.draft;
    seen.current = restored.draft;
    expected.current = [restored.draft];
    if (restored.draft !== current.current) {
      caret.current = restored.end;
      change.current(restored.draft);
    } else {
      caret.current = null;
    }
    void cancelDictation();
    field?.current?.focus();
  }, [dictating, field]);

  // Escape cancels an active dictation, discarding the in-flight segment without inserting/sending.
  useEffect(() => {
    if (!dictating) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (event.altKey && !held) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dictating, held, cancel]);

  const toggle = useCallback(() => {
    if (dictating) stop();
    else start();
  }, [dictating, start, stop]);

  const prepareSend = useCallback((text: string) => {
    const candidate = learning.current;
    const surface = source.current?.();
    if (!candidate || !over.current || candidate.consumed || surface?.sensitive || surface?.remote || !surface?.learn) return () => {};
    const corrected = correctedSegment(candidate.before.trimStart(), candidate.after.trimEnd(), text.trim());
    // Bind the correction and request to this send, not whichever recording is
    // current after onSend resolves. Rejection never calls this receipt.
    const before = candidate.spoken;
    const snapshot = { ...candidate.request, projectTerms: [...candidate.request.projectTerms],
      session: [...candidate.request.session], terminal: [...candidate.request.terminal] };
    return () => {
      if (candidate.consumed) return;
      candidate.consumed = true;
      if (learning.current === candidate) learning.current = null;
      if (corrected == null || corrected === before) return;
      void invoke("transcription_learn", { request: snapshot, before, after: corrected }).catch(() => {});
    };
  }, []);

  return { state, dictating, available, toggle, start, stop, cancel, held: held && dictating, prepareSend };
}

/**
 * The keys for dictation: its chord toggles the mic, and its held modifier
 * (Right Option by default on macOS) is hold-to-talk: the mic opens while the
 * key is down and closes when it is released. Pressing another key while it is
 * held makes it an ordinary combination, and a dictation it started stops.
 */
export function useDictationShortcuts(dictation: Dictation, enabled = true) {
  // Where dictation is not available the chord does nothing: it would only say so in an error.
  useShortcut("composer.dictate", dictation.toggle, { enabled: enabled && dictation.available !== false });
  // Only a dictation this hold opened is closed by its release; one toggled on stays on.
  const holding = useRef(false);
  useHeldShortcut(
    "composer.dictate",
    {
      onStart: () => {
        // Where dictation is not available there is no mic to open, and no error to show for a key held by habit.
        holding.current = dictation.available !== false && dictation.start({ held: true });
      },
      onEnd: () => {
        if (!holding.current) return;
        holding.current = false;
        if (dictation.dictating) dictation.stop();
      },
    },
    { enabled },
  );
}

/**
 * What the listening row says. A model that gives no live words says so, so
 * an empty composer reads as "not yet" rather than "not heard".
 */
/** What the Rust side says in place of the key, which only this side knows (it can be rebound). */
const DICTATION_SHORTCUT = "the dictation shortcut";

/** Error banner above the composer box, rendered on an opaque surface so it never interferes with the chat behind it. */
export function DictationStatus({ dictation }: { dictation: Dictation }) {
  const { state } = dictation;
  // A key to press again, so the chord rather than a key held to talk.
  const chord = useKeymap()["composer.dictate"].find((binding) => bindingKind(binding) !== "hold");
  const shortcut = chord ? joinKeycaps(keycaps(chord)) : "";
  const message = state.error && shortcut ? state.error.replace(DICTATION_SHORTCUT, shortcut) : state.error;
  if (!state.error || state.target !== null) return null;
  if (state.settings === "microphone") {
    return (
      // A narrow composer puts the actions under the words rather than squeezing them into a column. Neither asks for
      // more than the row has: in a composer under about 200px (760px window at 150% zoom) the words take the row's
      // width and the button's label shortens, where a fixed minimum pushed both through the row's edge.
      // In a composer under 24rem, where the actions always stand under the words, the row is a column instead, and in
      // a chat too short for it and the composer (760×600 at 150% zoom) it shrinks: the words scroll, the actions stay.
      <div role="alert" data-dictation-error className="relative z-10 mb-2 flex min-h-0 flex-wrap items-start gap-x-2.5 gap-y-2 rounded-lg border border-destructive/40 bg-popover px-3 py-2.5 shadow-surface @max-[24rem]:flex-col @max-[24rem]:flex-nowrap @max-[24rem]:items-stretch @max-[24rem]:gap-y-1.5 @max-[24rem]:py-2">
        {/* The icon and the words, as one: where they meet the actions on one row is where they did when they were apart. */}
        <div className="flex min-w-[min(13.625rem,100%)] flex-1 items-start gap-x-2.5 @max-[24rem]:min-h-[2.75rem] @max-[24rem]:flex-[0_1_auto] @max-[24rem]:overflow-y-auto overscroll-contain scrollbar-thin" data-dictation-error-words>
          <MicOff className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div className="min-w-[min(12rem,100%)] flex-1 @max-[24rem]:min-w-0">
            <div className="text-xs font-medium text-foreground">Microphone access is off for TerminalX</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{message}</div>
          </div>
        </div>
        <div className="ml-auto flex max-w-full min-w-0 items-center gap-2 @max-[24rem]:shrink-0">
          <Button size="sm" className="min-w-0 shrink" onClick={() => void openUrl(PRIVACY_SETTINGS_URLS.microphone)}><span className="truncate">Open System Settings</span></Button>
          <button type="button" aria-label="Dismiss" className="shrink-0 rounded-sm p-0.5 text-faint hover:bg-veil-strong hover:text-foreground" onClick={clearDictationError}>
            <X className="size-3.5" />
          </button>
        </div>
      </div>
    );
  }
  return (
    <div role="alert" data-dictation-error className="relative z-10 mb-2 flex items-center gap-2 rounded-lg border border-destructive/40 bg-popover px-3 py-2 text-xs text-destructive shadow-surface">
      <span className="flex-1">{state.error}</span>
      {state.settings && (
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 underline-offset-2 hover:underline"
          onClick={() => void openUrl(PRIVACY_SETTINGS_URLS[state.settings!])}
        >
          Open System Settings
          <ExternalLink className="size-3" />
        </button>
      )}
      <button type="button" className="underline-offset-2 hover:underline" onClick={clearDictationError}>
        Dismiss
      </button>
    </div>
  );
}

const WAVEFORM_WEIGHTS = [0.65, 1, 0.72] as const;
/** Press-and-hold duration (ms) on MicButton that transitions from click-toggle into push-to-talk. */
export const POINTER_PTT_HOLD_MS = 220;

/** Nothing when dictation is unsupported; calm ghost mic button or subtle recording pill beside Send when supported. */
export function MicButton({ dictation, disabled = false }: { dictation: Dictation; disabled?: boolean }) {
  const { state, dictating, available, toggle, start, stop, held } = dictation;
  const input = useTranscriptionInput();
  const keys = useShortcutKeys("composer.dictate");
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerPttRef = useRef<{ pointerId: number; active: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const dictatingRef = useRef(dictating);
  dictatingRef.current = dictating;
  const startRef = useRef(start);
  startRef.current = start;
  const stopRef = useRef(stop);
  stopRef.current = stop;

  const releasePointer = useCallback((event: PointerEvent) => {
    const current = pointerPttRef.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (holdTimerRef.current != null) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    pointerPttRef.current = null;
    window.removeEventListener("pointerup", releasePointer, true);
    window.removeEventListener("pointercancel", releasePointer, true);
    if (current.active) {
      suppressClickRef.current = true;
      if (dictatingRef.current) stopRef.current();
    }
  }, []);

  useEffect(() => {
    return () => {
      if (holdTimerRef.current != null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      pointerPttRef.current = null;
      window.removeEventListener("pointerup", releasePointer, true);
      window.removeEventListener("pointercancel", releasePointer, true);
    };
  }, [releasePointer]);

  if (available === false) return null;
  const listening = dictating && state.phase === "listening";
  const otherWindowActive = state.externalWindow != null;
  const buttonDisabled = (disabled && !dictating) || input.saving || (state.phase !== "idle" && !dictating) || (otherWindowActive && !dictating);
  const elapsedLabel = formatDictationElapsed(state.elapsedSec);
  const tooltipLabel = otherWindowActive && !dictating
    ? "Dictation is active in another window"
    : dictating
      ? held
        ? "Release to stop · Esc to cancel"
        : "Stop dictating · Esc to cancel"
      : `Dictate · ${state.engine}`;

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || buttonDisabled || dictating) return;
    suppressClickRef.current = false;
    if (holdTimerRef.current != null) clearTimeout(holdTimerRef.current);
    const pointerId = event.pointerId;
    pointerPttRef.current = { pointerId, active: false };
    window.addEventListener("pointerup", releasePointer, true);
    window.addEventListener("pointercancel", releasePointer, true);
    const targetEl = event.currentTarget;
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      const current = pointerPttRef.current;
      if (!current || current.pointerId !== pointerId) return;
      if (startRef.current({ held: true })) {
        current.active = true;
        try {
          targetEl.setPointerCapture?.(pointerId);
        } catch {
          /* ignore synthetic pointer events without active capture */
        }
      }
    }, POINTER_PTT_HOLD_MS);
  };

  const onClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    toggle();
  };

  return (
    // The input it records from is chosen in the composer's options menu (and in Settings), not beside it.
    <div className="flex shrink-0 items-center">
      <WithTooltip label={tooltipLabel} keys={keys}>
        <Button
          type="button"
          variant="ghost"
          size={dictating ? "sm" : "icon-sm"}
          aria-label={dictating ? "Stop dictating" : "Dictate"}
          aria-pressed={dictating}
          aria-busy={dictating && (state.phase === "starting" || state.phase === "finishing")}
          onPointerDown={onPointerDown}
          onClick={onClick}
          disabled={buttonDisabled}
          data-testid="composer-mic-button"
          data-dictation-phase={dictating ? state.phase : "idle"}
          data-dictation-ptt={dictating && held ? "true" : undefined}
          className={cn(
            "h-7 shrink-0 rounded-full transition-colors",
            dictating
              ? held
                ? "gap-1.5 border border-accent/60 bg-accent/10 px-2.5 text-foreground hover:bg-accent/15"
                : "gap-1.5 border border-hairline-strong bg-surface-raised/90 px-2.5 text-foreground hover:bg-surface-hover"
              : "w-7 text-muted-foreground hover:bg-veil-raised hover:text-foreground",
          )}
        >
          {dictating ? (
            <>
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  listening ? "bg-destructive/80" : "bg-muted-foreground/60",
                )}
              />
              {held && (
                <span
                  data-testid="dictation-ptt-indicator"
                  className="text-2xs font-medium uppercase tracking-wide text-accent"
                >
                  PTT
                </span>
              )}
              <span
                aria-hidden
                data-testid="dictation-waveform"
                className="inline-flex h-3 items-center gap-[2px] motion-reduce:hidden"
              >
                {WAVEFORM_WEIGHTS.map((weight, index) => {
                  const activeLevel = state.level > 0 ? Math.max(0.25, Math.min(1, state.level * weight)) : 0;
                  const heightPx = activeLevel > 0 ? Math.round(4 + activeLevel * 8) : undefined;
                  return (
                    <span
                      key={index}
                      style={heightPx != null ? { height: `${heightPx}px` } : undefined}
                      className={cn(
                        "w-[2px] rounded-full bg-foreground/65 transition-[height] duration-75",
                        heightPx == null && (
                          listening
                            ? index === 1
                              ? "h-3 animate-pulse-soft"
                              : "h-2 animate-pulse-soft"
                            : "h-1.5 opacity-55"
                        ),
                      )}
                    />
                  );
                })}
              </span>
              <span
                data-testid="dictation-elapsed"
                className="text-xs font-medium tabular-nums text-muted-foreground"
              >
                {elapsedLabel}
              </span>
            </>
          ) : (
            <Mic className="size-3.5" aria-hidden />
          )}
        </Button>
      </WithTooltip>
    </div>
  );
}
