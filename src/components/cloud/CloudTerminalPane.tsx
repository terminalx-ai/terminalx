import { useCallback, useMemo, useState } from "react";
import type { WorkspaceRpcClient, WorkspaceYou } from "@terminalx/portable/workspace";
import { adaptUnifiedClientForLegacyConsumers, type WorkspaceRpcClient as UnifiedWorkspaceRpcClient } from "@/lib/unifiedWorkspace";
import { REMOTE_DROP_REFUSAL, type TerminalDropRefusal } from "@/components/terminal/TerminalDrop";
import { TerminalView, createTerminal } from "@/components/terminal/TerminalView";
import { Button } from "@/components/ui/button";
import { RotateCcw } from "@/icons";
import { errorMessage } from "@/lib/api";
import { TERMINAL_APPROVER_REASON, canDrive } from "@/lib/cloudCollab";
import { usePeople } from "@/lib/cloudPeople";
import { cloudTerminalFactory, errorCode, takeControl, type CloudTerminal } from "@/lib/cloudTerminals";
import { getInstance } from "@/lib/terminal";
import { terminalSize } from "@/lib/terminalFit";
import { useMachinePlace } from "./workspacePlace";

/**
 * One cloud shell (PRO-26): its xterm, and who controls its input. Shared by
 * the cloud workspace page and a cloud session's terminal tabs. On a shared
 * workspace (PRO-30) it names who is typing and lets a manager or an
 * approving driver take control (PRO-88).
 */
export function CloudTerminalPane({
  workspace,
  terminal,
  client,
  unifiedClient = null,
  connected,
  manage,
  mayControl = manage,
  you = null,
  visible = true,
  focused,
  onRestart,
  base,
}: {
  workspace: string;
  terminal: CloudTerminal;
  client: WorkspaceRpcClient;
  /** Unified `WorkspaceRpcClient` bridged via `useCloudUnifiedWorkspace` (PRO-614). */
  unifiedClient?: UnifiedWorkspaceRpcClient | null;
  connected: boolean;
  manage: boolean;
  /** May take control (manage authority, or a manager or approving driver of a shared workspace). */
  mayControl?: boolean;
  /** Set on a runtime with `collab/1`. */
  you?: WorkspaceYou | null;
  /** Whether the terminal pane is currently visible on screen. */
  visible?: boolean;
  /** Whether the terminal should receive focus when shown. */
  focused?: boolean;
  /** Opens a new shell in place of one that ended; absent where this person cannot open terminals. */
  onRestart?: () => Promise<void>;
  base: () => ReturnType<typeof createTerminal>;
}) {
  const rpcClient = useMemo(
    () => adaptUnifiedClientForLegacyConsumers(unifiedClient, client),
    [unifiedClient, client],
  );
  // Names only matter on a shared workspace; a plain one fetches no roster.
  const nameOf = usePeople(!!you);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useCallback(() => cloudTerminalFactory(workspace, terminal, base)(), [workspace, terminal.id]);
  const controlling = terminal.control === "you";

  const machine = useMachinePlace();

  const control = async () => {
    setBusy(true);
    setError(null);
    try {
      const instance = getInstance(terminal.id, create);
      const box = instance.el.parentElement;
      const size = (box && terminalSize(instance.term, box)) ?? instance.fit.proposeDimensions();
      await takeControl(workspace, rpcClient, terminal.id, size && size.cols > 0 && size.rows > 0 ? { cols: size.cols, rows: size.rows } : null);
    } catch (e) {
      setError(inputErrorText(errorCode(e), Boolean(terminal.tabId), machine?.name));
    } finally {
      setBusy(false);
    }
  };

  const restart = async () => {
    if (!onRestart) return;
    setBusy(true);
    setError(null);
    try {
      await onRestart();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const ended = terminal.exited || terminal.gone === "runtime-restarted";

  let notice: string | null = null;
  if (terminal.gone === "runtime-restarted")
    notice = machine ? `This terminal ended when TerminalX restarted on ${machine.name}. Input is not sent anywhere.` : "This terminal ended when the workspace runtime restarted. Input is not sent anywhere.";
  else if (terminal.gone === "closed") notice = "This terminal was closed.";
  else if (terminal.exited) notice = `The shell exited${terminal.exitCode === null ? "" : ` with code ${terminal.exitCode}`}.`;
  else if (terminal.inputError) notice = `Input was not delivered: ${inputErrorText(terminal.inputError, false, machine?.name)}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="cloud-terminal" data-unified-bridge={unifiedClient ? "active" : undefined}>
      {!terminal.gone && !terminal.exited && !controlling && (
        <div className="flex items-center gap-2 border-b border-hairline px-3 py-1 text-xs text-muted-foreground" data-testid="cloud-terminal-viewer">
          <span>{viewerText(terminal, manage, mayControl, you, nameOf)}</span>
          {mayControl && (
            <Button size="sm" variant="outline" disabled={busy || !connected} onClick={() => void control()}>
              Take control
            </Button>
          )}
        </div>
      )}
      {notice && (
        <div className="flex items-center gap-2 border-b border-hairline px-3 py-1 text-xs text-muted-foreground">
          <p data-testid="cloud-terminal-notice">{notice}</p>
          {ended && onRestart && !terminal.tabId && !terminal.run && (
            <Button size="xs" variant="outline" disabled={busy || !connected} onClick={() => void restart()}>
              <RotateCcw aria-hidden /> Restart shell
            </Button>
          )}
        </div>
      )}
      {error && <p className="px-3 py-1 text-xs text-destructive">{error}</p>}
      <div className="min-h-0 flex-1">
        <TerminalView
          id={terminal.id}
          visible={visible}
          focused={focused}
          create={create}
          fit={controlling && !terminal.gone}
          shell={!terminal.tabId}
          title={terminal.title}
          dropRefusal={dropRefusal(terminal, mayControl)}
        />
      </div>
    </div>
  );
}

/**
 * What a cloud terminal does not take by drag and drop. A dropped file is
 * never typed: its path is one on this computer, not on the workspace.
 * Whoever cannot type there cannot drop text there either.
 */
export function dropRefusal(terminal: CloudTerminal, mayControl: boolean): TerminalDropRefusal {
  let watching: string | null = null;
  if (terminal.gone || terminal.exited) watching = "This terminal has ended. Nothing can be dropped on it.";
  else if (terminal.control !== "you") watching = mayControl ? "You are watching this terminal. Take control to drop into it." : "View only: you cannot drop into this terminal.";
  if (watching) return { files: watching, text: watching };
  return { files: REMOTE_DROP_REFUSAL.files };
}

/** Why this view only watches the terminal, and who controls it. */
export function viewerText(
  terminal: CloudTerminal,
  manage: boolean,
  mayControl: boolean,
  you: WorkspaceYou | null,
  nameOf: (userId: string | null | undefined) => string,
): string {
  const controller = terminal.controllerId;
  if (controller && controller === you?.userId) return "You control this terminal from another window or device; you are watching here.";
  if (controller) {
    const who = nameOf(controller);
    // Holding control is not typing: the banner says who has the input, not what they are doing with it.
    if (mayControl) return `${who} controls this terminal; you are watching.`;
    return canDrive(you) ? `${who} controls this terminal. You can watch; ${TERMINAL_APPROVER_REASON}` : `${who} controls this terminal. View only: you can watch; ask an admin for driver access to type.`;
  }
  if (you && !mayControl) {
    return canDrive(you) ? `You can watch this terminal; ${TERMINAL_APPROVER_REASON}` : "View only: you can watch this terminal; ask an admin for driver access to type.";
  }
  // An agent's own terminal starts with no controller at all.
  if (terminal.tabId && terminal.control === "none") return "Nobody controls this terminal yet; you are watching.";
  if (manage || mayControl) return "Another device controls this terminal's input and size; you are watching.";
  return "View only: this attachment cannot type into or resize terminals.";
}

export function inputErrorText(code: string, agent = false, machineName?: string): string {
  if (agent && code === "unavailable") return "the agent is not running.";
  switch (code) {
    case "lease_held":
      return "someone else is driving this tab.";
    case "not_controller":
      return "another device controls this terminal. Take control to type.";
    case "forbidden":
      return machineName
        ? `your access to ${machineName} does not allow typing in terminals.`
        : "your access to this workspace does not allow typing in terminals (it needs a workspace admin, or a driver who can approve permissions).";
    case "unavailable":
      return "the shell has exited.";
    case "not_found":
      return "the terminal no longer exists.";
    case "not connected":
      return machineName ? `not connected to ${machineName}.` : "not connected to the workspace.";
    default:
      return code;
  }
}
