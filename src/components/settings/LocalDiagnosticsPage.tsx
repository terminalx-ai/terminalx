import { useCallback, useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { ArrowLeft, Check, CircleAlert, Copy, Download, FolderOpen, Info, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import {
  getLocalDiagnosticsReport,
  getRedactedDiagnosticsJson,
  openFullDiskAccessSettings,
  openLogsFolder,
  saveRedactedDiagnosticsJson,
  type HealthCheckItem,
  type HealthFixAction,
  type LocalDiagnosticsReport,
} from "@/lib/localDiagnostics";
import { openSettingRow } from "@/lib/settingsLinks";
import type { SettingId } from "./settingsRegistry";

function statusTone(status: string): string {
  if (status === "ok" || status === "found" || status === "listening") return "text-add";
  if (status === "error") return "text-destructive";
  if (status === "warn" || status === "not found" || status === "not-running" || status === "missing") return "text-warning";
  return "text-muted-foreground";
}

function StatusIcon({ status }: { status: string }) {
  if (status === "ok") return <Check className="size-3.5 shrink-0 text-add" aria-hidden />;
  if (status === "error") return <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />;
  if (status === "warn") return <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />;
  return <Info className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * Settings › About › Diagnostics (PRO-142).
 *
 * Displays fast local facts (app version/build, OS, agent binaries with paths
 * and `--version` or `"not found"`, control socket path/state, TerminalX home,
 * worktree folder, and last 50 redacted app log errors) alongside grouped
 * health checks (`Agents`, `Relay and cloud`, `Git and GitHub`, `This Mac`)
 * and redacted export actions.
 */
export function LocalDiagnosticsPage({ onBack }: { onBack?: () => void }) {
  const [report, setReport] = useState<LocalDiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"copy" | "export" | "logs" | null>(null);
  const [actionNotice, setActionNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const loadSeq = useRef(0);

  const runChecks = useCallback(async () => {
    const current = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const next = await getLocalDiagnosticsReport();
      if (current !== loadSeq.current) return;
      setReport(next);
    } catch (failure) {
      if (current !== loadSeq.current) return;
      setError(errorMessage(failure));
    } finally {
      if (current === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runChecks();
    return () => {
      loadSeq.current += 1;
    };
  }, [runChecks]);

  const copyRedactedReport = async () => {
    setBusyAction("copy");
    setActionNotice(null);
    try {
      const jsonText = await getRedactedDiagnosticsJson();
      await copyText(jsonText);
      setActionNotice({ ok: true, text: "Copied redacted JSON report to clipboard." });
    } catch (failure) {
      setActionNotice({ ok: false, text: errorMessage(failure) });
    } finally {
      setBusyAction(null);
    }
  };

  const exportJson = async () => {
    setActionNotice(null);
    const chosen = await save({
      title: "Export local diagnostics",
      defaultPath: `terminalx-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    }).catch(() => null);
    if (!chosen) return;
    setBusyAction("export");
    try {
      await saveRedactedDiagnosticsJson(chosen);
      setActionNotice({ ok: true, text: `Saved redacted report to ${chosen}` });
    } catch (failure) {
      setActionNotice({ ok: false, text: errorMessage(failure) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenLogs = async () => {
    setBusyAction("logs");
    setActionNotice(null);
    try {
      await openLogsFolder();
    } catch (failure) {
      setActionNotice({ ok: false, text: errorMessage(failure) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFixAction = async (action: HealthFixAction) => {
    setActionNotice(null);
    try {
      if (action.kind === "open-system-settings") {
        await openFullDiskAccessSettings();
      } else if (action.kind === "open-settings" && action.target) {
        openSettingRow(action.target as SettingId);
      } else if (action.kind === "open-logs") {
        await openLogsFolder();
      } else if (action.kind === "run-checks") {
        await runChecks();
      }
    } catch (failure) {
      setActionNotice({ ok: false, text: errorMessage(failure) });
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="local-diagnostics-page">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {onBack && (
            <Button variant="ghost" size="sm" onClick={onBack} aria-label="Back to About">
              <ArrowLeft className="size-3.5" /> About
            </Button>
          )}
          <h3 className="text-base font-semibold">Diagnostics</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void runChecks()}>
            {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
            Run checks again
          </Button>
          <Button size="sm" variant="outline" disabled={busyAction !== null} onClick={() => void copyRedactedReport()}>
            {busyAction === "copy" ? <ProcessingMark size="icon" tone="current" decorative /> : <Copy />}
            Copy redacted report
          </Button>
          <Button size="sm" variant="outline" disabled={busyAction !== null} onClick={() => void exportJson()}>
            {busyAction === "export" ? <ProcessingMark size="icon" tone="current" decorative /> : <Download />}
            Export JSON
          </Button>
          <Button size="sm" variant="outline" disabled={busyAction !== null} onClick={() => void handleOpenLogs()}>
            {busyAction === "logs" ? <ProcessingMark size="icon" tone="current" decorative /> : <FolderOpen />}
            Open logs folder
          </Button>
        </div>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        Local environment facts, agent binaries, health checks, and recent errors. Reports exclude API keys, tokens, credentials, and sensitive environment variables.
      </p>

      {actionNotice && (
        <p role={actionNotice.ok ? "status" : "alert"} className={cn("text-xs", actionNotice.ok ? "text-muted-foreground" : "text-destructive")}>
          {actionNotice.text}
        </p>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {loading && !report && (
        <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <ProcessingMark tone="current" decorative className="size-3.5" /> Collecting local diagnostics…
        </p>
      )}

      {report && (
        <>
          <section aria-label="Local facts" className="rounded-lg border border-hairline bg-well/50 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h4 className="text-xs font-medium uppercase tracking-wide text-faint">Local facts</h4>
              <span className="text-2xs tabular-nums text-faint">Loaded in {report.elapsedMs} ms</span>
            </div>
            <dl className="grid grid-cols-[minmax(8rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
              <dt className="text-muted-foreground">App version</dt>
              <dd className="font-mono break-all">
                {report.app.version} <span className="text-faint">({report.app.build})</span>
              </dd>
              <dt className="text-muted-foreground">OS</dt>
              <dd className="font-mono break-all">
                {report.os.version} · {report.os.arch}
              </dd>
              <dt className="text-muted-foreground">Control socket</dt>
              <dd className="flex flex-wrap items-center gap-2 font-mono break-all">
                <span className={cn("font-sans font-medium", statusTone(report.controlSocket.state))}>
                  {report.controlSocket.state}
                </span>
                <span className="text-muted-foreground">{report.controlSocket.path}</span>
              </dd>
              <dt className="text-muted-foreground">TerminalX home</dt>
              <dd className="font-mono break-all">{report.paths.terminalxHome}</dd>
              <dt className="text-muted-foreground">Worktree folder</dt>
              <dd className="font-mono break-all">{report.paths.worktreeDir}</dd>
              <dt className="text-muted-foreground">Logs folder</dt>
              <dd className="font-mono break-all">{report.paths.logsDir}</dd>
            </dl>
          </section>

          <section aria-label="Agent binaries" className="rounded-lg border border-hairline bg-well/50 p-3">
            <h4 className="mb-2 text-xs font-medium uppercase tracking-wide text-faint">Agent binaries</h4>
            {report.agents.length > 0 ? (
              <ul className="flex flex-col divide-y divide-hairline text-xs">
                {report.agents.map((agent) => (
                  <li key={agent.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5 first:pt-0 last:pb-0">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="font-medium text-foreground">{agent.name}</span>
                      <span className={cn("text-2xs font-medium", statusTone(agent.status))}>
                        {agent.status === "found" ? (agent.version ?? "found") : "not found"}
                      </span>
                    </div>
                    <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                      {agent.path ?? `\`${agent.binary}\` not found`}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">No agents registered.</p>
            )}
          </section>

          <section aria-label="Health checks" className="flex flex-col gap-3">
            <h4 className="text-xs font-medium uppercase tracking-wide text-faint">Health checks</h4>
            <div className="grid gap-3 md:grid-cols-2">
              {report.healthChecks.map((group) => (
                <div key={group.id} data-testid={`health-group-${group.id}`} className="rounded-lg border border-hairline bg-well/50 p-3">
                  <h5 className="mb-2 text-xs font-medium text-foreground">{group.title}</h5>
                  <ul className="flex flex-col gap-2 text-xs">
                    {group.checks.map((check: HealthCheckItem) => (
                      <li key={check.id} className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2">
                          <span className="mt-0.5">
                            <StatusIcon status={check.status} />
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-baseline gap-x-1.5">
                              <span className="font-medium text-foreground">{check.label}</span>
                              <span className={cn("text-2xs", statusTone(check.status))}>{check.summary}</span>
                            </div>
                            {check.detail && (
                              <div className="mt-0.5 break-all text-2xs text-muted-foreground">{check.detail}</div>
                            )}
                          </div>
                        </div>
                        {check.fixAction && (
                          <Button
                            size="xs"
                            variant="outline"
                            className="shrink-0"
                            onClick={() => void handleFixAction(check.fixAction!)}
                          >
                            {check.fixAction.label}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>

          <section aria-label="Recent app log errors" className="rounded-lg border border-hairline bg-well/50 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h4 className="text-xs font-medium uppercase tracking-wide text-faint">
                Recent app log errors ({report.recentErrors.length} / 50)
              </h4>
            </div>
            {report.recentErrors.length > 0 ? (
              <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto font-mono text-2xs">
                {report.recentErrors.map((entry, index) => (
                  <li key={`${entry.source}:${index}`} className="rounded bg-background/60 px-2 py-1 break-all">
                    <span className={cn("mr-1.5 uppercase", entry.level === "error" ? "text-destructive" : "text-warning")}>
                      [{entry.source}:{entry.level}]
                    </span>
                    <span className="text-foreground">{entry.message}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">No recent errors in desktop.log or runtime.log.</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
