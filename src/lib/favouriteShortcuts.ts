import { useMemo, useRef } from "react";
import { FAVOURITE_SHORTCUT_IDS } from "@/lib/favouriteModels";
import { useShortcut } from "@/lib/hotkeys";
import { showError } from "@/lib/errorToasts";
import { openSettingRow } from "@/lib/settingsLinks";

/** The key of a favourite nobody saved was pressed on purpose: say what is missing, and lead there. Pressed again, the same notice stays. */
export function sayNoFavourite(index: number): void {
  showError("Save a model as a favourite in Settings, Default models", undefined, {
    title: `No favourite ${index + 1} yet`,
    key: "no-favourite",
    tone: "warning",
    copy: false,
    actions: [{ label: "Open settings", primary: true, run: () => openSettingRow("defaultModels.slots") }],
  });
}

/**
 * Bind the keys of the first favourite models, wherever a model is chosen. `pick` gets the favourite's place in the
 * list, and returns `false` for a place with nothing in it, which lets the keys through. `priority` is for what
 * opens over a composer (its model menu, a dialog) and takes the keys before it.
 */
export function useFavouriteModelShortcuts(pick: (index: number) => void | boolean, { enabled = true, priority }: { enabled?: boolean; priority?: number } = {}) {
  const latest = useRef(pick);
  latest.current = pick;
  const handlers = useMemo(() => FAVOURITE_SHORTCUT_IDS.map((_, index) => () => latest.current(index)), []);
  // A fixed list, so the hooks are the same ones in every render.
  FAVOURITE_SHORTCUT_IDS.forEach((id, index) => useShortcut(id, handlers[index], { global: true, enabled, priority }));
}
