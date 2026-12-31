import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { cn } from "@/lib/cn";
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

const FIELD = "tx-field w-full min-w-0 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint";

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
              <Notice tone="failed" title={retrySameKey ? "It is not certain that the agent started" : "The agent did not start"}>{error}</Notice>
            </div>
          )}

          <DialogFooter className="mt-1">
            <Button variant="ghost" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant="accent" busy={submitting} disabled={!canSubmit} data-testid="grok-build-launch-submit">
              {retrySameKey ? "Try again" : `Start on ${grokBuildPlatformLabel(platform)}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
