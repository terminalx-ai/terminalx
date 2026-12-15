/**
 * How the person last acted: a menu or popover closed with the pointer does not send focus back to
 * its trigger. A tooltip-wrapped trigger would open its tooltip on that focus and keep it open over
 * the page (G7). Closed from the keyboard, focus goes back to the trigger as usual.
 */
let pointerLast = false;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", () => { pointerLast = true; }, true);
  document.addEventListener("keydown", () => { pointerLast = false; }, true);
}

/** The shared `onCloseAutoFocus` of menus and popovers: no focus return after a pointer close. */
export function returnFocusAfterKeyboardOnly(event: Event) {
  if (pointerLast) event.preventDefault();
}
