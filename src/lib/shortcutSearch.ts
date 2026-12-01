import {
  SHORTCUT_GROUPS,
  bindingText,
  isMac,
  keycaps,
  normalizeBinding,
  physicalCode,
  type Keymap,
  type ShortcutAction,
  type ShortcutGroup,
  type ShortcutId,
} from "@/lib/shortcuts";

const SHORTCUT_ALIASES: Partial<Record<ShortcutId, readonly string[]>> = {
  "app.addProject": ["add repository", "repo", "folder"],
  "app.zenMode": ["focus", "distraction free", "hide chrome"],
  "app.shortcutCheatSheet": ["cheat sheet", "reference", "overlay", "help"],
  "app.shortcuts": ["keybindings", "hotkeys", "preferences"],
  "nav.back": ["history", "previous view"],
  "nav.forward": ["history", "next view"],
  "session.copyLink": ["copy session link", "url", "share"],
};

function searchHaystack(action: ShortcutAction, bindings: readonly string[], mac: boolean): string {
  const parts: string[] = [
    action.label,
    action.group,
    action.id,
    ...(SHORTCUT_ALIASES[action.id] ?? []),
  ];
  for (const binding of bindings) {
    parts.push(binding, bindingText(binding, mac), keycaps(binding, mac).join(" "));
    const code = physicalCode(binding);
    if (code) parts.push(code, "physical");
  }
  return parts.join(" ").toLowerCase();
}

/** Match an action against a free-text query (matching action names, groups, aliases and key names). */
export function matchesShortcutQuery(
  action: ShortcutAction,
  bindings: readonly string[],
  query: string,
  mac = isMac,
): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const haystack = searchHaystack(action, bindings, mac);
  return tokens.every((token) => haystack.includes(token));
}

/** Filter shortcut actions by a free-text query. */
export function filterShortcutsByQuery(
  actions: readonly ShortcutAction[],
  keymap: Keymap,
  query: string,
  mac = isMac,
): ShortcutAction[] {
  if (!query.trim()) return [...actions];
  return actions.filter((action) => matchesShortcutQuery(action, keymap[action.id] ?? [], query, mac));
}

/** Find actions bound to a pressed chord (matching both layout chord and physical `code:` bindings). */
export function findShortcutsByChord(
  actions: readonly ShortcutAction[],
  keymap: Keymap,
  chord: string,
  physicalChord?: string,
): ShortcutAction[] {
  const normalizedChord = chord ? normalizeBinding(chord) : "";
  const normalizedPhysical = physicalChord ? normalizeBinding(physicalChord) : "";
  if (!normalizedChord && !normalizedPhysical) return [];
  return actions.filter((action) => {
    const bindings = keymap[action.id] ?? [];
    return bindings.some(
      (binding) =>
        (!!normalizedChord && binding === normalizedChord) ||
        (!!normalizedPhysical && binding === normalizedPhysical),
    );
  });
}

/** Group a list of actions by SHORTCUT_GROUPS, preserving registry order and dropping empty groups. */
export function groupShortcuts(
  actions: readonly ShortcutAction[],
): { group: ShortcutGroup; actions: ShortcutAction[] }[] {
  const out: { group: ShortcutGroup; actions: ShortcutAction[] }[] = [];
  for (const group of SHORTCUT_GROUPS) {
    const items = actions.filter((action) => action.group === group);
    if (items.length) out.push({ group, actions: items });
  }
  return out;
}
