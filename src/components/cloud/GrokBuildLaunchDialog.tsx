import { useEffect, useMemo, useRef, useState } from "react";
import { Cloud, GitBranch, Play } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { OnyxSelect } from "@/components/ui/select";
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

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `gb-${crypto.randomUUID()}`;
  }
  return `gb-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function GrokBuildLaunchDialog({
  open,
  onOpenChange,
  organizationId,
  platforms = DEFAULT_PLATFORMS,
  onLaunched,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string | null;
  platforms?: readonly GrokBuildPlatformDescriptor[];
  onLaunched: (result: { agent: GrokBuildAgent; run: GrokBuildRun }) => void;
}) {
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
  const [retrySameKey, setRetrySameKey] = useState(false);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey());
  const payloadSignatureRef = useRef<string>("");

  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    setRetrySameKey(false);
    idempotencyKeyRef.current = createIdempotencyKey();
    payloadSignatureRef.current = "";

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

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const normalizedRepo = normalizeGrokBuildRepository(repository);
    if (!normalizedRepo) return;

    const payload = {
      repository: normalizedRepo,
      platform,
      prompt: prompt.trim(),
      branch: branchSupported && branch.trim() ? branch.trim() : null,
      model: model || null,
      autoCreatePr,
    };
    const signature = JSON.stringify(payload);
    // Keep the exact idempotency key when retrying the same payload after a 502/503; rotate on any edit.
    if (payloadSignatureRef.current && payloadSignatureRef.current !== signature) {
      idempotencyKeyRef.current = createIdempotencyKey();
    }
    payloadSignatureRef.current = signature;

    setSubmitting(true);
    setError(null);
    try {
      const response = await api.grokBuildLaunchAgent(idempotencyKeyRef.current, payload, organizationId);
      setRetrySameKey(false);
      onLaunched({ agent: response.agent, run: response.run });
      setPrompt("");
      onOpenChange(false);
    } catch (failure) {
      const record = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      const code = typeof record.code === "string" ? record.code : null;
      const retryAfterSeconds = typeof record.retryAfterSeconds === "number" ? record.retryAfterSeconds : null;
      const shouldKeepKey = record.retryWithSameIdempotencyKey === true;
      setRetrySameKey(shouldKeepKey);
      if (!shouldKeepKey) {
        idempotencyKeyRef.current = createIdempotencyKey();
      }
      setError(grokBuildErrorMessage(code, { retryAfterSeconds }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" data-testid="grok-build-launch-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <Cloud className="size-4 text-accent" />
            Launch Grok Build Cloud Agent
          </DialogTitle>
          <DialogDescription className="text-xs">
            Run an autonomous coding task on a dedicated Ubuntu, Windows, or macOS cloud VM.
          </DialogDescription>
        </DialogHeader>

        <form className="flex flex-col gap-3.5" onSubmit={(e) => void handleSubmit(e)}>
          {/* Operating system selector */}
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">Operating system</span>
            <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Operating system">
              {(GROK_BUILD_PLATFORMS as readonly GrokBuildPlatform[]).map((id) => {
                const desc = effectivePlatforms.find((item) => item.id === id);
                const selected = platform === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`grok-build-os-${id}`}
                    onClick={() => setPlatform(id)}
                    className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors ${
                      selected
                        ? "border-accent bg-accent/10 text-foreground"
                        : "border-hairline bg-card text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span className="text-xs font-medium">{desc?.label ?? grokBuildPlatformLabel(id)}</span>
                    <span className="text-2xs text-faint">{desc?.beta ? "Beta preview" : "Standard"}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Repository picker */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="grok-build-repo-input" className="text-xs font-medium text-foreground">
              GitHub repository
            </label>
            {repositories.length > 0 && (
              <OnyxSelect
                aria-label="Choose organization repository"
                variant="compact"
                value={repositories.some((r) => r.cloneUrl === repository) ? repository : "__custom__"}
                onValueChange={(value) => {
                  if (value !== "__custom__") setRepository(value);
                }}
                options={[
                  ...repositories.map((repo) => ({
                    value: repo.cloneUrl!,
                    label: repo.fullName || repo.cloneUrl!,
                  })),
                  { value: "__custom__", label: "Custom GitHub URL…" },
                ]}
              />
            )}
            <input
              id="grok-build-repo-input"
              type="url"
              value={repository}
              onChange={(e) => setRepository(e.target.value)}
              placeholder="https://github.com/owner/repo"
              className="h-8 rounded-md border border-hairline bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="grok-build-repo-input"
            />
            {repository.trim() && validation.repository && (
              <p className="text-2xs text-destructive">{validation.repository}</p>
            )}
          </div>

          {/* Branch (Ubuntu only) + Model */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="grok-build-branch-input" className="flex items-center gap-1 text-xs font-medium text-foreground">
                <GitBranch className="size-3 text-faint" />
                Starting branch <span className="font-normal text-faint">(optional)</span>
              </label>
              <input
                id="grok-build-branch-input"
                type="text"
                value={branchSupported ? branch : ""}
                disabled={!branchSupported}
                onChange={(e) => setBranch(e.target.value)}
                placeholder={branchSupported ? "Default branch" : "Default branch (Ubuntu only)"}
                className="h-8 rounded-md border border-hairline bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                data-testid="grok-build-branch-input"
              />
              {!branchSupported && (
                <p className="text-2xs text-faint" data-testid="grok-build-branch-note">
                  {grokBuildPlatformLabel(platform)} launches use the repository's default branch.
                </p>
              )}
              {branchSupported && validation.branch && (
                <p className="text-2xs text-destructive">{validation.branch}</p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">Model</span>
              <OnyxSelect
                aria-label="Model"
                data-testid="grok-build-model-select"
                variant="compact"
                value={model || "__auto__"}
                onValueChange={(value) => setModel(value === "__auto__" ? "" : value)}
                options={[
                  { value: "__auto__", label: "Auto (Grok Build default)" },
                  ...models.map((item) => ({ value: item.id, label: item.displayName || item.id })),
                ]}
              />
            </div>
          </div>

          {/* Task prompt */}
          <div className="flex flex-col gap-1">
            <label htmlFor="grok-build-prompt-input" className="text-xs font-medium text-foreground">
              Task prompt
            </label>
            <textarea
              id="grok-build-prompt-input"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Run end-to-end tests on this branch, verify all features, and record a video."
              className="rounded-md border border-hairline bg-background px-2.5 py-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="grok-build-prompt-input"
            />
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={autoCreatePr}
              onChange={(e) => setAutoCreatePr(e.target.checked)}
              data-testid="grok-build-auto-pr"
            />
            <span>Automatically open a pull request when the agent finishes</span>
          </label>

          {error && (
            <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert" data-testid="grok-build-launch-error">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-hairline pt-3">
            <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" size="sm" disabled={!canSubmit} data-testid="grok-build-launch-submit">
              {submitting ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />}
              {retrySameKey ? "Retry launch" : `Launch on ${grokBuildPlatformLabel(platform)}`}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
