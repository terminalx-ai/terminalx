/** An absolute folder path as a chip shows it (`/Users/alice/code/app` -> `~/code/app`). */
export { homeLike as shortFolderPath } from "@/lib/homePath";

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
