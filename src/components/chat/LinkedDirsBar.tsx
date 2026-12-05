/** Shorten an absolute folder path for chip display (e.g. `/Users/alice/code/app` -> `~/code/app`). */
export function shortFolderPath(path: string): string {
  const homeMatch = path.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (homeMatch) return `~${homeMatch[1] ?? ""}`;
  return path;
}

/**
 * Composer banner for directories linked to this tab via `/add-dir` or
 * `@ → Add directory…` (PRO-213). Intentionally hidden inside the chat
 * composer so linked swarm/temp paths never clutter the input box; the
 * underlying linked-directory grants and dialog/menu controls stay active.
 */
export function LinkedDirsBar({
  dirs: _dirs,
  disabled: _disabled = false,
  onRemove: _onRemove,
}: {
  dirs: readonly string[];
  disabled?: boolean;
  onRemove: (dir: string) => void;
}) {
  return null;
}
