import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";

/** Whether a remembered sidebar fold key is currently expanded. */
export function isFoldOpen(
  sidebarSections: Readonly<Record<string, "expanded" | "collapsed" | string>>,
  key: string,
  byDefault: boolean,
): boolean {
  const stored = sidebarSections[key];
  return stored ? stored === "expanded" : byDefault;
}

/** A fold the sidebar remembers between launches. */
export function useFold(key: string, byDefault: boolean): [boolean, () => void] {
  const { sidebarSections } = usePrefs();
  const open = isFoldOpen(sidebarSections, key, byDefault);
  return [open, () => setPrefs({ sidebarSections: { ...getPrefs().sidebarSections, [key]: open ? "collapsed" : "expanded" } })];
}
