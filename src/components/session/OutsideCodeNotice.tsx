import { useState } from "react";
import { GitPullRequest } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Band } from "@/components/ui/Band";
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
    <Band
      role="note"
      label="Code from another repository"
      data-testid="outside-code"
      icon={GitPullRequest}
      title={<>This is code from {session.outsideCode}. Setup has not run, Git hooks and the project's Claude and Codex settings are off here, and no private files were copied.</>}
      error={error}
      action={<Button size="xs" variant="secondary" disabled={starting} onClick={() => void start()}>{starting ? "Starting…" : "Run setup"}</Button>}
    >
      {setupWaitsText(run)}
    </Band>
  );
}
