import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented } from "@/components/ui/controls";
import {
  REMOTE_LISTEN_CHOICES,
  ROOT_WARNING,
  listenChoice,
  listeningText,
  publicCallersText,
  runsAsText,
  sudoText,
  useMachineHosting,
} from "@/lib/machineListen";
import type { MachineListen } from "@/types/machines";
import { pageCard, pageHeading } from "./MachinePageAgents";
import { RootClaudeNotice } from "./RootClaudeNotice";

const REMOTE_OPTIONS = REMOTE_LISTEN_CHOICES.map((choice) => ({
  value: choice.value,
  label: choice.label,
  title: choice.exposes,
}));

/**
 * Listening and privileges on a machine's page (PRO-487): where it listens
 * (including `Loopback (SSH tunnel)` with zero public ports), the one-time
 * question about its public address, and whether its runtime runs as root or
 * can become root. Changing it needs `machine/9` and a computer that manages
 * the machine.
 */
export function MachinePageHosting({ name, sshHost, client, connected, manage }: { name: string; sshHost?: string | null; client: WorkspaceRpcClient | null; connected: boolean; manage: boolean }) {
  const hosting = useMachineHosting(client, connected);
  let body;
  if (hosting.listen) {
    const status = hosting.listen;
    const choice = listenChoice(status.choice);
    const callers = publicCallersText(status);
    const sudo = hosting.runsAs ? sudoText(hosting.runsAs) : null;
    const onChange = manage ? (listen: MachineListen, allowPublic: boolean) => void hosting.setListen(listen, allowPublic) : undefined;
    body = (
      <div className="px-3.5 py-2">
        <div className="grid gap-2.5 text-body" data-testid="machine-hosting" data-listen={status.choice}>
          {status.askPublic && (
            <div role="alert" data-tone="attention" className="tx-notice grid gap-2 rounded-xl px-4 py-3" data-testid="machine-hosting-ask-public">
              <p className="text-foreground">
                {name} listens on a public address. Since this update, callers from public addresses are refused until you decide; it stays reachable through the relay and your private networks.
              </p>
              {onChange && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" disabled={hosting.busy} onClick={() => onChange("all", true)}>
                    Keep the public address
                  </Button>
                  <Button size="sm" variant="secondary" disabled={hosting.busy} onClick={() => onChange("lan", false)}>
                    Close it
                  </Button>
                </div>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <span className="text-foreground">Where it listens</span>
            {onChange ? (
              <Segmented
                packed
                aria-label={`Where ${name} listens`}
                value={status.choice}
                options={REMOTE_OPTIONS}
                disabled={hosting.busy}
                // A public address is answered only by its own, explicit choice: moving between choices never carries it along.
                onChange={(next) => onChange(next, false)}
              />
            ) : (
              <span className="text-muted-foreground">{choice.label}</span>
            )}
          </div>
          <p className="text-muted-foreground" data-testid="machine-hosting-listening">
            {choice.exposes} {listeningText(status)}
            {!status.chosen && " Nobody has chosen yet: it listens as it did before this setting."}
          </p>
          {status.choice === "all" &&
            (onChange ? (
              <Checkbox label="Answer callers from public addresses" checked={status.allowPublic} disabled={hosting.busy} onChange={(on) => onChange("all", on)} className="text-body">
                Answer callers from public addresses
              </Checkbox>
            ) : (
              callers && <p className="text-muted-foreground">{callers}</p>
            ))}
          {hosting.runsAs && (
            <p className={hosting.runsAs.root ? "text-destructive" : "text-muted-foreground"} data-testid="machine-hosting-runs-as" data-root={hosting.runsAs.root}>
              {runsAsText(hosting.runsAs)}
              {hosting.runsAs.root ? `. ${ROOT_WARNING}` : sudo ? ` · ${sudo}` : "."}
            </p>
          )}
          {hosting.runsAs?.root && (
            <RootClaudeNotice fallback={hosting.runsAs.claudeRootFallback} host={sshHost ?? name} testId="machine-root-claude-notice" />
          )}
        </div>
        {hosting.error && (
          <p role="alert" className="mt-2 text-body text-destructive">
            {hosting.error}
          </p>
        )}
      </div>
    );
  } else {
    const text = !connected
      ? `Shown once ${name} is connected.`
      : !hosting.ready
        ? "Reading where it listens…"
        : hosting.error
          ? `Could not read where it listens: ${hosting.error}`
          : `${name} runs a TerminalX that does not say where it listens.`;
    body = <p className="px-3.5 py-3 text-support text-muted-foreground">{text}</p>;
  }
  return (
    <section className="grid gap-1" data-testid="machine-page-hosting" aria-label="Listening and privileges">
      <h3 className={pageHeading}>Listening and privileges</h3>
      <div className={pageCard}>{body}</div>
    </section>
  );
}
