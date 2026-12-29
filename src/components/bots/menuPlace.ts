export interface MenuPlace {
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const GAP = 6;
const EDGE = 12;

/** Under its button, or above it when it does not fit below and there is more room above. Never past the window's edge. */
export function menuPlace(button: { top: number; bottom: number }, windowHeight: number, wanted: number): MenuPlace {
  const below = windowHeight - EDGE - (button.bottom + GAP);
  const above = button.top - GAP - EDGE;
  if (below < wanted && above > below) return { bottom: windowHeight - button.top + GAP, maxHeight: Math.max(0, above) };
  return { top: button.bottom + GAP, maxHeight: Math.max(0, below) };
}
