import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import {
  api,
  type CloudSelectedRepository,
  type GrokBuildAgent,
  type GrokBuildModel,
  type GrokBuildPlatform,
  type GrokBuildPlatformDescriptor,
  type GrokBuildRun,
} from "@/lib/api";
import {
  GROK_BUILD_PLATFORMS,
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  normalizeGrokBuildRepository,
  validateGrokBuildLaunch,
} from "@terminalx/portable/grokBuild";

const DEFAULT_PLATFORMS: readonly GrokBuildPlatformDescriptor[] = [
  { id: "ubuntu", label: "Ubuntu", beta: false, branchSelection: true },
  { id: "windows", label: "Windows", beta: true, branchSelection: false },
  { id: "macos", label: "macOS", beta: true, branchSelection: false },
];

const FIELD = "tx-field w-full min-w-0 rounded-lg bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint";

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `gb-${crypto.randomUUID()}`;
  }
  return `gb-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/** What a start asks for. */
interface StartRequest {
  repository: string;
  platform: GrokBuildPlatform;
  prompt: string;
  branch: string | null;
  model: string | null;
  autoCreatePr: boolean;
}

/** What came of a start. Only a start whose outcome is unknown keeps its key. */
type Outcome = { agent: GrokBuildAgent; run: GrokBuildRun } | { error: string; unknown: boolean };

/** A start that is on its way, or whose outcome is not known. */
interface UnsettledStart {
  key: string;
  request: StartRequest;
  /** The answer that is still to come. */
  sending: Promise<Outcome> | null;
}

/**
 * The unsettled start of each organization. Each start is billed, and the same key starts nothing twice, so it is kept
 * when the dialog closes or its page is left.
 */
const unsettledStarts = new Map<string, UnsettledStart>();

function failureOf(failure: unknown): Outcome {
  const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
  const code = typeof record.code === "string" ? record.code : null;
  const retryAfterSeconds = typeof record.retryAfterSeconds === "number" ? record.retryAfterSeconds : null;
  return { error: grokBuildErrorMessage(code, { retryAfterSeconds }), unknown: record.retryWithSameIdempotencyKey === true };
}

/** Send a start, and keep it as the organization's unsettled one until its outcome is known. */
function send(place: string, organizationId: string | null, key: string, request: StartRequest): UnsettledStart {
  const before = unsettledStarts.get(place);
  const start: UnsettledStart = { key, request, sending: null };
  start.sending = api.grokBuildLaunchAgent(key, request, organizationId).then(
    ({ agent, run }): Outcome => ({ agent, run }),
    failureOf,
  ).then((outcome) => {
    start.sending = null;
    if (unsettledStarts.get(place) === start && !("error" in outcome && outcome.unknown)) {
      // One that certainly did not start says nothing about the one before it.
      if ("error" in outcome && before && before.key !== key) unsettledStarts.set(place, before);
      else unsettledStarts.delete(place);
    }
    return outcome;
  });
  unsettledStarts.set(place, start);
  return start;
}

export function GrokBuildLaunchDialog({
  open,
  onOpenChange,
  organizationId,
  platforms = DEFAULT_PLATFORMS,
  onLaunched,
  onUncertain,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string | null;
  platforms?: readonly GrokBuildPlatformDescriptor[];
  onLaunched: (result: { agent: GrokBuildAgent; run: GrokBuildRun }) => void;
  /** It is not certain that an agent started: the list of agents may tell. */
  onUncertain?: () => void;
}) {
  const place = organizationId ?? "";
  const [repositories, setRepositories] = useState<CloudSelectedRepository[]>([]);
  const [models, setModels] = useState<GrokBuildModel[]>([]);
  const [repository, setRepository] = useState("");
  const [platform, setPlatform] = useState<GrokBuildPlatform>("ubuntu");
  const [branch, setBranch] = useState("");
  const [model, setModel] = useState("");
  const [autoCreatePr, setAutoCreatePr] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorUnknown, setErrorUnknown] = useState(false);
  const [unsettled, setUnsettled] = useState<UnsettledStart | null>(null);
  const awaited = useRef<UnsettledStart | null>(null);
  const submittingRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;

  /** Show what came of `start`, once, whichever dialog sent it. */
  const settle = async (start: UnsettledStart) => {
    if (awaited.current === start || !start.sending) return;
    awaited.current = start;
    setSubmitting(true);
    setError(null);
    setErrorUnknown(false);
    const outcome = await start.sending;
    awaited.current = null;
    setSubmitting(false);
    setUnsettled(unsettledStarts.get(place) ?? null);
    if ("error" in outcome) {
      setError(outcome.error);
      setErrorUnknown(outcome.unknown);
      if (outcome.unknown) onUncertain?.();
      return;
    }
    onLaunched(outcome);
    setPrompt("");
    onOpenChange(false);
  };

  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    setErrorUnknown(false);
    const left = unsettledStarts.get(place) ?? null;
    setUnsettled(left);
    if (left) {
      const { request } = left;
      setPrompt(request.prompt);
      setPlatform(request.platform);
      setRepository(request.repository);
      setBranch(request.branch ?? "");
      setModel(request.model ?? "");
      setAutoCreatePr(request.autoCreatePr);
      if (left.sending) void settle(left);
      else {
        setError("Look for this task in the list of agents first. Trying again with nothing changed does not start a second one.");
        setErrorUnknown(true);
        onUncertain?.();
      }
    }

    api
      .cloudWorkspaceRepositories(organizationId)
      .then((res) => {
        if (!live) return;
        const usable = res.repositories.filter((repo) => Boolean(repo.cloneUrl));
        setRepositories(usable);
        if (usable[0]?.cloneUrl) {
          setRepository((prev) => prev || usable[0]!.cloneUrl || "");
        }
      })
      .catch(() => undefined);

    api
      .grokBuildModels(organizationId)
      .then((res) => {
        if (live) setModels(res.models);
      })
      .catch(() => undefined);

    return () => {
      live = false;
    };
  }, [open, organizationId]);

  const effectivePlatforms = platforms.length > 0 ? platforms : DEFAULT_PLATFORMS;
  const selectedPlatform = effectivePlatforms.find((p) => p.id === platform) ?? effectivePlatforms[0]!;
  const branchSupported = selectedPlatform.branchSelection;

  const effectiveBranch = branchSupported ? branch.trim() : "";
  const validation = useMemo(
    () =>
      validateGrokBuildLaunch({
        repository,
        platform,
        branch: effectiveBranch || null,
        prompt,
      }),
    [repository, platform, effectiveBranch, prompt],
  );
  const canSubmit = !submitting && Object.keys(validation).length === 0;
  const normalizedRepo = normalizeGrokBuildRepository(repository);
  const payload: StartRequest | null = normalizedRepo ? {
    repository: normalizedRepo,
    platform,
    prompt: prompt.trim(),
    branch: branchSupported && branch.trim() ? branch.trim() : null,
    model: model || null,
    autoCreatePr,
  } : null;
  // The branch as it was sent counts as unchanged too: what the platforms offer can be known only later.
  const sent = unsettled?.request;
  const unchanged = !!sent && !!payload && [payload.branch, branch.trim() || null].includes(sent.branch)
    && JSON.stringify({ ...payload, branch: sent.branch }) === JSON.stringify(sent);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submittingRef.current || !canSubmit || !payload) return;
    submittingRef.current = true;
    try {
      if (unsettled && unchanged) {
        await settle(send(place, organizationId, unsettled.key, unsettled.request));
        return;
      }
      if (unsettled) {
        const confirmed = await confirmInApp({
          title: "Start another agent?",
          body: "It is not certain whether the one before started. If it did, both work, and Grok Build bills both. Look for it in the list of agents first.",
          action: "Start another",
          cancel: "Not now",
        });
        if (!confirmed || !openRef.current) return;
      }
      await settle(send(place, organizationId, createIdempotencyKey(), payload));
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && submittingRef.current) return; onOpenChange(next); }}>
      <DialogContent data-testid="grok-build-launch-dialog">
        <DialogHeader>
          <DialogTitle>New Grok Build agent</DialogTitle>
          <DialogDescription>It works on one task on its own VM. Grok Build bills the run to the connected account.</DialogDescription>
        </DialogHeader>

        <form className="flex flex-col gap-4" onSubmit={(e) => void handleSubmit(e)}>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="grok-build-prompt-input" className="text-body font-medium text-foreground">Task</label>
            <textarea
              id="grok-build-prompt-input"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Run the end-to-end tests, check every feature, and record a video."
              className={cn(FIELD, "py-2")}
              data-testid="grok-build-prompt-input"
            />
            {prompt.trim() && validation.prompt && <p className="text-body text-destructive">{validation.prompt}</p>}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-body font-medium text-foreground">Operating system</span>
            <Segmented
              aria-label="Operating system"
              value={platform}
              onChange={setPlatform}
              options={(GROK_BUILD_PLATFORMS as readonly GrokBuildPlatform[]).map((id) => ({
                value: id,
                label: <span data-testid={`grok-build-os-${id}`}>{effectivePlatforms.find((item) => item.id === id)?.label ?? grokBuildPlatformLabel(id)}</span>,
              }))}
            />
            {selectedPlatform.beta && <p className="text-support text-muted-foreground">{selectedPlatform.label} VMs are in beta.</p>}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="grok-build-repo-input" className="text-body font-medium text-foreground">GitHub repository</label>
            {repositories.length > 0 && (
              <OnyxSelect
                aria-label="Choose a repository of the organization"
                value={repositories.some((r) => r.cloneUrl === repository) ? repository : "__custom__"}
                onValueChange={(value) => {
                  if (value !== "__custom__") setRepository(value);
                }}
                options={[
                  ...repositories.map((repo) => ({
                    value: repo.cloneUrl!,
                    label: repo.fullName || repo.cloneUrl!,
                  })),
                  { value: "__custom__", label: "Another GitHub address" },
                ]}
              />
            )}
            <input
              id="grok-build-repo-input"
              type="url"
              value={repository}
              onChange={(e) => setRepository(e.target.value)}
              placeholder="https://github.com/owner/repo"
              className={cn(FIELD, "h-9")}
              data-testid="grok-build-repo-input"
            />
            {repository.trim() && validation.repository && <p className="text-body text-destructive">{validation.repository}</p>}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor="grok-build-branch-input" className="text-body font-medium text-foreground">
                Starting branch <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <input
                id="grok-build-branch-input"
                type="text"
                value={branchSupported ? branch : ""}
                disabled={!branchSupported}
                aria-describedby={branchSupported ? undefined : "grok-build-branch-note"}
                onChange={(e) => setBranch(e.target.value)}
                placeholder="Default branch"
                className={cn(FIELD, "h-9 disabled:cursor-not-allowed disabled:opacity-50")}
                data-testid="grok-build-branch-input"
              />
              {!branchSupported && (
                <p id="grok-build-branch-note" className="text-support text-muted-foreground" data-testid="grok-build-branch-note">
                  {grokBuildPlatformLabel(platform)} VMs always start from the default branch.
                </p>
              )}
              {branchSupported && validation.branch && <p className="text-body text-destructive">{validation.branch}</p>}
            </div>

            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-body font-medium text-foreground">Model</span>
              <OnyxSelect
                aria-label="Model"
                data-testid="grok-build-model-select"
                value={model || "__auto__"}
                onValueChange={(value) => setModel(value === "__auto__" ? "" : value)}
                options={[
                  { value: "__auto__", label: "Chosen by Grok Build" },
                  ...models.map((item) => ({ value: item.id, label: item.displayName || item.id })),
                ]}
              />
            </div>
          </div>

          <Checkbox checked={autoCreatePr} onChange={setAutoCreatePr} label="Open a pull request when the agent finishes" className="shrink self-start">
            <span data-testid="grok-build-auto-pr">Open a pull request when the agent finishes</span>
          </Checkbox>

          {error && (
            <div data-testid="grok-build-launch-error">
              <Notice tone="failed" title={errorUnknown ? "It is not certain that the agent started" : "The agent did not start"}>{error}</Notice>
            </div>
          )}

          <DialogFooter className="mt-1">
            <Button variant="ghost" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant="accent" busy={submitting} disabled={!canSubmit} data-testid="grok-build-launch-submit">
              {unchanged ? "Try again" : `Start on ${grokBuildPlatformLabel(platform)}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
