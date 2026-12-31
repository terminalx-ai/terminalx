import { useEffect, useState } from "react";
import { isInFolder, isWindowsPath, shortPath, trimTrailingSeparators } from "@/lib/paths";

/** What follows the home folder, with `/` on every system: `~/code/shop-web`. */
const withSlashes = (path: string, rest: string) => `~${isWindowsPath(path) ? rest.replace(/\\/g, "/") : rest}`;

/**
 * The home directory written as `~`, the way the design shows paths. Only for
 * what is read: never copy, open or send the result, and keep the whole path
 * in the tooltip.
 */
export function homeShort(path: string, home: string | null): string {
  if (!home || !isInFolder(home, path)) return path;
  return withSlashes(path, path.slice(trimTrailingSeparators(home).length));
}

/** The same where the home folder is not known, as on another computer: told by its usual place. */
export function homeLike(path: string): string {
  const short = shortPath(path);
  return short.startsWith("~") && short !== path ? withSlashes(path, short.slice(1)) : path;
}

/** The reader's home directory, so paths under it can be written with `~`. Null until known, or outside the app. */
export function useHome(): string | null {
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void import("@tauri-apps/api/path").then((paths) => paths.homeDir()).then((dir) => live && setHome(trimTrailingSeparators(dir))).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return home;
}
