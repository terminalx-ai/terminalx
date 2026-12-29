import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { configuration, type CodexProjectLeftOut } from "@/lib/configuration";

/**
 * Above the composer of a Codex chat that started without the settings its
 * project brings along: what is missing, and the way to approve it. The
 * runtime decides at every start; this only asks it again when the tab moves.
 */
export function CodexProjectNotice({ sessionId, tabId, moved }: { sessionId: string; tabId: string; moved: string }) {
  const [left, setLeft] = useState<CodexProjectLeftOut | null>(null);
  const [asked, setAsked] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.resolve(configuration.codexLeftOut(sessionId, tabId)).then((next) => { if (live) setLeft(next ?? null); }).catch(() => { if (live) setLeft(null); });
    return () => { live = false; };
  }, [sessionId, tabId, moved, asked]);
  if (!left) return null;
  const review = () => {
    setBusy(true);
    setError(null);
    void configuration.codexReview(sessionId, tabId)
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => { setBusy(false); setAsked((n) => n + 1); });
  };
  return (
    <section aria-label="Project settings for Codex" data-testid="codex-project-left-out" title={left.files.join("\n")}>
      <Notice action={left.approvable && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={review}>Review</Button>}>
        <p className="text-foreground">
          {left.approvable
            ? "This project's own Codex settings and AGENTS.md are not used until you approve them."
            : "This project's own Codex settings and AGENTS.md are not used: the settings cannot be read whole."}
        </p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </Notice>
    </section>
  );
}
