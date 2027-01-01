import { api } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import { thisComputer } from "@/lib/platform";

/**
 * Says once what became of a damaged session list: its last good copy was put
 * back, or there was none. Without it the sidebar would change, or be empty,
 * with no word about why. Called after the sessions are read, which is what
 * finds the damage.
 */
export async function showSessionListNotice(): Promise<void> {
  // A runtime or a browser preview without the command has nothing to say.
  const notice = await api.takeSessionListNotice().catch(() => null);
  if (!notice) return;
  const kept = `The damaged file was kept: ${notice.setAside}`;
  if (notice.restored) {
    showError("The list was damaged, so TerminalX put its last good copy back. A title or tab from the last few minutes before that can be missing", kept, {
      title: "Your session list was restored", key: "session-list", tone: "warning",
    });
  } else {
    showError(`There was no good copy to put back, so the list starts empty. What was said in your sessions is still on ${thisComputer}`, kept, {
      title: "Your session list was damaged", key: "session-list", tone: "warning",
    });
  }
}
