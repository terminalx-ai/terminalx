import { useEffect, useState } from "react";
import { GitPullRequest } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Band } from "@/components/ui/Band";
import { errorMessage } from "@/lib/api";
import { configuration, type OutsideCodeInFolder } from "@/lib/configuration";

/**
 * A session whose folder is on another repository's branch, checked out there
 * by hand or by an agent. The runtime asks the folder at every start of an
 * agent; this asks it again as the session moves and as the window comes back.
 */
export function FolderCodeNotice({ sessionId, moved }: { sessionId: string; moved: string }) {
  const [found, setFound] = useState<OutsideCodeInFolder | null>(null);
  const [asked, setAsked] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.resolve(configuration.outsideCodeInFolder(sessionId)).then((next) => { if (live) setFound(next ?? null); }).catch(() => { if (live) setFound(null); });
    return () => { live = false; };
  }, [sessionId, moved, asked]);
  useEffect(() => {
    const again = () => setAsked((n) => n + 1);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, []);
  if (!found) return null;
  const review = () => {
    setBusy(true); setError(null);
    void configuration.outsideCodeReview(sessionId)
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => { setBusy(false); setAsked((n) => n + 1); });
  };
  return (
    <Band
      role="note"
      label="Folder on another repository's branch"
      data-testid="folder-code"
      icon={GitPullRequest}
      title={<>This folder is on {found.branch}, {found.takenIn ? "which holds code" : "code"} from {found.from}. The project's Claude and Codex settings are off here. Git hooks are off for the agent here.</>}
      error={error}
      action={<Button size="xs" variant="secondary" disabled={busy} onClick={review}>Use them on this branch</Button>}
    >
      Your terminal and your other branches are as before.{found.takenIn && " If this is the branch your project works into, set it as the project's base branch in Settings."}
    </Band>
  );
}
