import { errorMessage } from "@/lib/api";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import { invalidateLocalCommands } from "@/lib/localCommands";

/** Which shelf's files could not be written, and why. Kept between visits, so the same reason is said once and not on each. */
const unwritten = new Map<string, string>();
/** What was last said about servers of the person's own that stayed, for the same reason. */
const kept = new Map<string, string>();

/** Whether the last attempt for this shelf failed, so that it is made again even when nothing is on. */
export const pluginFilesFailed = (shelf: string) => unwritten.has(shelf);

/** Writes a shelf's plugins into what the agents on this computer read, and says what the person has to know about it. */
export async function writePluginFiles(shelf: string, write: () => Promise<unknown>): Promise<void> {
  let result: unknown;
  try {
    result = await write();
  } catch (cause) {
    const reason = errorMessage(cause);
    const said = [...unwritten.values()].includes(reason);
    unwritten.set(shelf, reason);
    if (!said) showError("The agents on this computer don’t have your latest plugin changes", cause, { title: "Couldn’t update the plugins", key: "plugin-files" });
    return;
  }
  if (unwritten.delete(shelf) && !unwritten.size) dismissErrorKey("plugin-files");
  invalidateLocalCommands();
  const notes = Array.isArray(result) ? result.join(" ") : "";
  if (kept.get(shelf) === notes) return;
  if (notes) showError(notes, undefined, { title: "Your own server was kept", tone: "warning", key: `plugin-kept-${shelf}`, copy: false });
  else dismissErrorKey(`plugin-kept-${shelf}`);
  kept.set(shelf, notes);
}
