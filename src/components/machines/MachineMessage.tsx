import type { ReactNode } from "react";
import { thisComputer } from "@/lib/platform";
import { Notice } from "@/components/ui/page";

/**
 * The inline messages of screen 21.09: one rounded line with its icon, saying
 * what is wrong with a machine and what to do. The "needs update" one is
 * `MachineFeatureNotice`, drawn the same way. An action (Try again, Pair
 * again) sits at the line's end.
 */
export type MachineMessageKind = "unreachable" | "signIn" | "projectMissing" | "accessRemoved" | "localOnly";



/** Built-in browser, computer use, dictation into a terminal and Local VM run on the computer a person sits at (decision 7). */
export const MACHINE_LOCAL_ONLY = "Browser and computer use aren't available on another machine.";

/** The words of each message (21.09). */
export function machineMessageText(kind: MachineMessageKind, words: { name: string; agent?: string; project?: string }): string {
  switch (kind) {
    case "unreachable":
      return `${words.name} isn't reachable. Sessions there keep running.`;
    case "signIn":
      return `${words.agent ?? "The agent"} isn't signed in on ${words.name}. Sign in from its page.`;
    case "projectMissing":
      return `${words.project ?? "This project"} isn't a project on ${words.name} yet. Add it there first.`;
    case "accessRemoved":
      return `${words.name} no longer allows ${thisComputer}. Pair again to reconnect.`;
    case "localOnly":
      return MACHINE_LOCAL_ONLY;
  }
}

export function MachineMessage({
  kind,
  name,
  agent,
  project,
  action,
  className,
}: {
  kind: MachineMessageKind;
  name: string;
  agent?: string;
  project?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div data-testid="machine-message" data-kind={kind} className={className}>
      <Notice tone={kind === "unreachable" || kind === "accessRemoved" ? "failed" : "neutral"} className="py-2.5" action={action && <span className="flex shrink-0 items-center gap-1.5">{action}</span>}>
        <p className="text-foreground">{machineMessageText(kind, { name, agent, project })}</p>
      </Notice>
    </div>
  );
}
