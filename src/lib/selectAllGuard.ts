import { isMac } from "@/lib/platform";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.contentEditable === "true") return true;
  const ce = target.getAttribute("contenteditable");
  if (ce === "" || ce === "true") return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isTerminalElement(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(".xterm, .terminal-host");
}

function isEditorElement(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(".cm-editor");
}

function isBrowserSurfaceElement(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('[data-testid="browser-surface"]');
}

/** True when focus is inside an interactive VNC surface where keys belong to the remote desktop. */
export function inVnc(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('[data-testid="vnc-view"][data-interactive="true"]');
}

/**
 * True where ⌘A / Ctrl+A should keep its normal select-all behaviour (PRO-138):
 * text inputs/textareas/contenteditable fields, terminals, the code editor,
 * interactive VNC surfaces, and the embedded browser surface.
 */
export function allowSelectAll(target: EventTarget | null): boolean {
  return isEditableElement(target) || isTerminalElement(target) || isEditorElement(target) || isBrowserSurfaceElement(target) || inVnc(target);
}

/**
 * True when a keydown is a bare ⌘A / Ctrl+A outside editable elements, terminals
 * and the code editor, so it should be prevented from selecting the whole window.
 */
export function shouldPreventSelectAll(e: KeyboardEvent, mac = isMac): boolean {
  const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primary || e.altKey || e.shiftKey) return false;
  if (e.key.toLowerCase() !== "a" && e.code !== "KeyA") return false;
  return !allowSelectAll(e.target);
}
