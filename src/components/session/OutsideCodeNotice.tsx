import { useState } from "react";
import { GitPullRequest } from "lucide-react";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { rerunSetup, useWorkspaceSetup, type WorkspaceSetup } from "@/lib/workspaceSetup";
import type { SessionEntry } from "@/types/session";

/** What "Run setup" does there, for the person to read before they press it. */
export function setupWaitsText(run: Pick<WorkspaceSetup, "command" | "waits"> | undefined): string {
  const { files = [], moreFiles = 0, actions = [] } = run?.waits ?? {};
  const steps = [
    "turns the project's Git hooks and its Claude and Codex settings on here",
    files.length > 0 && `copies ${files.join(", ")}${moreFiles > 0 ? ` and ${moreFiles} more` : ""} into this workspace`,
    run?.command && `runs \`${run.command.trim().split("\n").join("; ")}\``,
    actions.length > 0 && `starts ${actions.join(", ")}`,
  ].filter((step): step is string => !!step);
  return `Run setup ${steps.length > 1 ? `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}` : steps[0]}.`;
}

/** A session on another repository's code, until the person has run its setup. */
export function OutsideCodeNotice({ session }: { session: Pick<SessionEntry, "id" | "outsideCode" | "outsideCodeHeld"> }) {
  const run = useWorkspaceSetup(session.outsideCodeHeld ? session.id : null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!session.outsideCode || !session.outsideCodeHeld) return null;
  const start = async () => {
    setStarting(true); setError(null);
    try { await rerunSetup(session.id); } catch (cause) { setError(errorMessage(cause)); }
    finally { setStarting(false); }
  };
  return (
    <div role="note" aria-label="Code from another repository" data-testid="outside-code" className="flex shrink-0 items-start gap-2 border-b border-hairline bg-surface-subtle px-3.5 py-2 text-xs">
      <GitPullRequest className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-foreground">This is code from {session.outsideCode}. Setup has not run, Git hooks and the project's Claude and Codex settings are off here, and no private files were copied.</p>
        <p className="break-words text-muted-foreground">{setupWaitsText(run)}</p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </div>
      <Button size="xs" variant="outline" disabled={starting} onClick={() => void start()}>{starting ? "Starting…" : "Run setup"}</Button>
    </div>
  );
}
