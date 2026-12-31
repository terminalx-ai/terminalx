import { useEffect, useId, useMemo, useState } from "react";
import { Check, Copy, EllipsisVertical, ExternalLink, RefreshCw, Settings, Terminal } from "@/icons";
import { ProjectGlyph } from "@/components/layout/ProjectRail";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { Facts, Notice, Page, PageHeader, Section, StateWord, Steps, type Fact, type Step } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { WithTooltip } from "@/components/ui/tooltip";
import { api, errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { basename } from "@/lib/paths";
import { requestProjectSettings } from "@/lib/projectAdded";
import {
  buildOpenPullRequestPrompt,
  classifyDiffLine,
  defaultOpenStepId,
  formatSetupLead,
  isCodeCheckDetail,
} from "@/lib/repoSetup";
import { openIssues, openNewSessionWithPrompt, openProjectOverview, startSessionIn, useSessionStore } from "@/lib/sessions";
import type { RepoSetupCheck, RepoSetupReport } from "@/types/repoSetup";

const DIFF_LINE_CLASS = {
  header: "text-muted-foreground",
  hunk: "text-muted-foreground",
  add: "text-add",
  remove: "text-destructive",
  context: "text-foreground",
} as const;

/**
 * Set up `<project>`: shows how agents can run and verify a repository using four connected steps,
 * plain-word check facts, a collapsed `AGENTS.md` diff preview, and one solid action to open a pull request.
 */
export function RepoSetupView({ path }: { path: string }) {
  const store = useSessionStore();
  const project = store.projects.find((entry) => entry.path === path) ?? null;
  const projectName = project?.name ?? basename(path);

  const [report, setReport] = useState<RepoSetupReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const [pickedStep, setPickedStep] = useState<string | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [copiedItem, setCopiedItem] = useState<"prompt" | "status" | null>(null);
  const [applyingAgents, setApplyingAgents] = useState(false);

  const [secretTarget, setSecretTarget] = useState<RepoSetupCheck | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [secretSaving, setSecretSaving] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);
  const secretInputId = useId();

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    api.repoSetupStatus(path).then(
      (next) => {
        if (!live) return;
        setReport(next);
      },
      (cause) => {
        if (!live) return;
        setError(errorMessage(cause));
      },
    ).finally(() => {
      if (live) setLoading(false);
    });
    return () => {
      live = false;
    };
  }, [path, reloads]);

  const activeStep = pickedStep ?? (report ? defaultOpenStepId(report) : "verify");
  const lead = useMemo(() => (report ? formatSetupLead(report) : "Checking how agents can run and test this project."), [report]);

  const copyFromMenu = async (kind: "prompt" | "status") => {
    if (!report) return;
    setActionError(null);
    const text = kind === "prompt" ? report.setupPrompt : report.statusCommand;
    try {
      await copyText(text);
      setCopiedItem(kind);
      window.setTimeout(() => setCopiedItem((current) => (current === kind ? null : current)), 1800);
    } catch (cause) {
      setActionError(errorMessage(cause));
    }
  };

  const handleOpenPullRequest = () => {
    if (!report) return;
    setActionError(null);
    openNewSessionWithPrompt(buildOpenPullRequestPrompt(report), { projectPath: path });
  };

  const handleApplyAgentsMd = async () => {
    if (!report || applyingAgents) return;
    setApplyingAgents(true);
    setActionError(null);
    try {
      const result = await api.repoSetupApplyAgentsMd(path, true);
      setReport(result.report);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setApplyingAgents(false);
    }
  };

  const openSecretDialog = (check: RepoSetupCheck) => {
    setSecretTarget(check);
    setSecretValue("");
    setSecretError(null);
  };

  const saveSecret = async () => {
    if (!secretTarget?.envKey) return;
    const trimmed = secretValue.trim();
    if (!trimmed) {
      setSecretError("Enter a test key value before saving.");
      return;
    }
    setSecretSaving(true);
    setSecretError(null);
    try {
      const updated = await api.repoSetupSaveSecret(path, secretTarget.envKey, trimmed);
      setReport(updated);
      setSecretTarget(null);
      setSecretValue("");
    } catch (cause) {
      setSecretError(errorMessage(cause));
    } finally {
      setSecretSaving(false);
    }
  };

  const steps: Step[] = useMemo(() => {
    if (!report) return [];
    const byId = new Map(report.steps.map((step) => [step.id, step]));

    const stateOf = (id: string): Step["state"] => {
      if (id === activeStep) return "now";
      const base = byId.get(id)?.state;
      if (base === "done") return "done";
      if (base === "failed") return "failed";
      return "later";
    };

    const checkFacts: Fact[] = report.checks.map((check) => {
      if (check.kind === "secret") {
        return {
          label: check.label,
          value: (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <StateWord tone={check.tone}>{check.status}</StateWord>
                {check.note && <span className="text-support text-muted-foreground">· {check.note}</span>}
              </div>
              <Button variant="secondary" size="xs" onClick={() => openSecretDialog(check)}>
                Add secret
              </Button>
            </div>
          ),
        };
      }

      return {
        label: check.label,
        value: (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <span className={cn(isCodeCheckDetail(check) ? "font-mono text-code text-foreground" : "text-code text-foreground")}>
              {check.detail}
            </span>
            <StateWord tone={check.tone}>{check.status}</StateWord>
          </div>
        ),
      };
    });

    const githubStep = byId.get("github");
    const workStep = byId.get("work-source");
    const verifyStep = byId.get("verify");
    const firstTaskStep = byId.get("first-task");

    return [
      {
        id: "github",
        title: githubStep?.title ?? "Connect GitHub",
        note: activeStep === "github" ? undefined : report.github.summary,
        state: stateOf("github"),
        content: (
          <div className="flex flex-col gap-3">
            <Facts
              facts={[
                {
                  label: "Repository",
                  value: report.github.repo
                    ? <span className="font-mono text-code text-foreground">{report.github.repo}</span>
                    : <span className="text-body text-muted-foreground">No GitHub remote detected</span>,
                },
                {
                  label: "GitHub CLI",
                  value: (
                    <StateWord tone={report.github.ghAuthenticated ? "done" : report.github.ghInstalled ? "attention" : "neutral"}>
                      {report.github.ghAuthenticated ? "Signed in" : report.github.ghInstalled ? "Installed, sign in with gh" : "Not installed"}
                    </StateWord>
                  ),
                },
              ]}
            />
            <div className="flex flex-wrap items-center gap-2">
              {report.github.repo && (
                <Button variant="secondary" size="sm" onClick={() => void openExternalWebUrl(`https://github.com/${report.github.repo}`)}>
                  <ExternalLink />Open on GitHub
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => requestProjectSettings(path, "general")}>
                <Settings />Project settings
              </Button>
            </div>
          </div>
        ),
      },
      {
        id: "work-source",
        title: workStep?.title ?? "Choose where work comes from",
        note: activeStep === "work-source" ? undefined : report.workSource.summary,
        state: stateOf("work-source"),
        content: (
          <div className="flex flex-col gap-3">
            <Facts
              facts={[
                {
                  label: "Connected",
                  value: report.workSource.sources.length > 0
                    ? <span className="text-body text-foreground">{report.workSource.sources.join(" · ")}</span>
                    : <span className="text-body text-muted-foreground">No issue tracker or channel connected yet</span>,
                },
              ]}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => openIssues()}>
                Open issues
              </Button>
              <Button variant="ghost" size="sm" onClick={() => requestProjectSettings(path, "general")}>
                <Settings />Project settings
              </Button>
            </div>
          </div>
        ),
      },
      {
        id: "verify",
        title: verifyStep?.title ?? "Check that it runs",
        note: activeStep === "verify" ? undefined : verifyStep?.summary,
        state: stateOf("verify"),
        content: (
          <div className="flex flex-col gap-4">
            <Facts facts={checkFacts} />
            <Section fold title="See what will be added to AGENTS.md" onOpenChange={setDiffOpen}>
              {diffOpen && (
                <div className="flex flex-col gap-3">
                  <DiffPreview diff={report.agentsMdDiff} label="Proposed AGENTS.md diff" />
                  {report.verifyJsonDiff && (
                    <Section fold title="See .terminalx/verify.json">
                      <DiffPreview diff={report.verifyJsonDiff} label="Proposed verify.json diff" />
                    </Section>
                  )}
                </div>
              )}
            </Section>
          </div>
        ),
      },
      {
        id: "first-task",
        title: firstTaskStep?.title ?? "Start a first task",
        note: activeStep === "first-task" ? "Start a session once the checks above look right." : undefined,
        state: stateOf("first-task"),
        content: (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => startSessionIn(path, path)}>
              Start a session
            </Button>
            <Button variant="ghost" size="sm" onClick={() => openProjectOverview(path)}>
              Back to {projectName}
            </Button>
          </div>
        ),
      },
    ];
  }, [activeStep, diffOpen, path, projectName, report]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Page width="reading" data-testid="repo-setup">
        <PageHeader
          back={{ label: projectName, onBack: () => openProjectOverview(path) }}
          icon={project && <span className="mt-0.5"><ProjectGlyph project={project} size={28} /></span>}
          title={`Set up ${projectName}`}
          lead={lead}
          actions={
            <>
              <DropdownMenu>
                <WithTooltip label="More setup actions">
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label="More setup actions">
                      {loading && report ? <ProcessingMark size="icon" tone="current" decorative /> : <EllipsisVertical />}
                    </Button>
                  </DropdownMenuTrigger>
                </WithTooltip>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem disabled={!report || applyingAgents} onSelect={() => void handleApplyAgentsMd()}>
                    <Check />Write AGENTS.md now
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={!report} onSelect={() => void copyFromMenu("prompt")}>
                    {copiedItem === "prompt" ? <Check /> : <Copy />}Copy setup prompt
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!report} onSelect={() => void copyFromMenu("status")}>
                    {copiedItem === "status" ? <Check /> : <Terminal />}Copy status command
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={loading} onSelect={() => setReloads((n) => n + 1)}>
                    <RefreshCw />Check again
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="accent" disabled={!report || loading} onClick={handleOpenPullRequest}>
                Open pull request
              </Button>
            </>
          }
        />

        {error && (
          <Notice
            tone="failed"
            title="This repository could not be checked"
            action={<Button size="sm" variant="secondary" onClick={() => setReloads((n) => n + 1)}>Try again</Button>}
          >
            {error}
          </Notice>
        )}

        {actionError && (
          <Notice tone="failed" title="That action could not finish" onDismiss={() => setActionError(null)}>
            {actionError}
          </Notice>
        )}

        {report && <Steps steps={steps} onPick={(id) => setPickedStep(id)} />}
      </Page>

      <Dialog open={!!secretTarget} onOpenChange={(open) => { if (!open) setSecretTarget(null); }}>
        <DialogContent width="max-w-md">
          <DialogTitle>Add {secretTarget?.label ?? "secret"}</DialogTitle>
          <DialogDescription>
            Saved to <span className="font-mono text-code">.env.local</span> in this repository for{" "}
            <span className="font-mono text-code">{secretTarget?.envKey}</span>. TerminalX never prints this value back.
          </DialogDescription>
          <form
            className="mt-4 flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void saveSecret();
            }}
          >
            <div className="flex flex-col gap-1.5">
              <label htmlFor={secretInputId} className="text-body font-medium text-foreground">
                Test key value
              </label>
              <input
                id={secretInputId}
                type="password"
                autoComplete="off"
                value={secretValue}
                onChange={(event) => setSecretValue(event.target.value)}
                placeholder={secretTarget?.envKey ?? "Value"}
                className="tx-field h-8 w-full rounded-[10px] bg-transparent px-3 font-mono text-code text-foreground outline-none placeholder:text-faint"
              />
            </div>
            {secretError && <p role="alert" className="text-body text-destructive">{secretError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" onClick={() => setSecretTarget(null)}>Cancel</Button>
              <Button type="submit" variant="secondary" busy={secretSaving} disabled={secretSaving}>
                Save to .env.local
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function DiffPreview({ diff, label }: { diff: string; label: string }) {
  const lines = diff.replace(/\n$/, "").split("\n");
  return (
    <pre aria-label={label} className="tx-quiet overflow-x-auto rounded-lg p-3 font-mono text-code leading-5">
      {lines.map((line, index) => (
        <div key={index} className={DIFF_LINE_CLASS[classifyDiffLine(line)]}>
          {line || " "}
        </div>
      ))}
    </pre>
  );
}
