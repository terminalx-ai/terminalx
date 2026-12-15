import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage, skills } from "@/lib/api";
import { cn } from "@/lib/cn";
import { thisComputer } from "@/lib/platform";
import type { RepoSkill, SkillInstallAgent, SkillInstalled, SkillInstallPreview } from "@/types/skills";

const FIELD = "h-9 w-full rounded-xl border border-hairline bg-well px-3 font-mono text-xs outline-none placeholder:text-faint transition-colors focus:border-ring/50 focus:ring-2 focus:ring-ring/20";

const AGENT_LABEL: Record<SkillInstallAgent, string> = { claude: "Claude Code", codex: "Codex" };

function newId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type Phase = { kind: "idle" } | { kind: "previewing"; id: string } | { kind: "installing" };

/** Clean-up nobody waits on (the dialog closing, a new preview) still says when it failed. */
function putAwayFailed(what: string) {
  return (cause: unknown) => console.warn(`Install from git: could not ${what}: ${errorMessage(cause)}`);
}

/**
 * Skills › Install from git…: download a repository over https://, show what
 * each skill in it would install and where, and install the chosen one for
 * Claude Code, Codex or both. The backend refuses anything unsafe and says why.
 */
export function InstallSkillDialog({ onClose, onInstalled }: { onClose: () => void; onInstalled: () => void }) {
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [preview, setPreview] = useState<SkillInstallPreview | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [agents, setAgents] = useState<Set<SkillInstallAgent>>(new Set(["claude"]));
  const [error, setError] = useState<string | null>(null);
  const [installed, setInstalled] = useState<SkillInstalled[] | null>(null);
  // What the backend still holds for this dialog, put away when it closes.
  const running = useRef<string | null>(null);
  const token = useRef<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (running.current) void Promise.resolve(skills.installCancel(running.current)).catch(putAwayFailed("cancel the download"));
      if (token.current) void Promise.resolve(skills.installDiscard(token.current)).catch(putAwayFailed("remove the downloaded preview"));
    };
  }, []);

  const putAway = () => {
    if (token.current) void Promise.resolve(skills.installDiscard(token.current)).catch(putAwayFailed("remove the downloaded preview"));
    token.current = null;
    setPreview(null);
    setChosen(null);
  };

  const runPreview = async () => {
    if (!url.trim() || phase.kind !== "idle") return;
    putAway();
    setError(null);
    setInstalled(null);
    const id = newId();
    running.current = id;
    setPhase({ kind: "previewing", id });
    try {
      const next = await skills.installPreview(id, url.trim(), folder.trim() || null);
      running.current = null;
      if (!alive.current) {
        void Promise.resolve(skills.installDiscard(next.token)).catch(putAwayFailed("remove the downloaded preview"));
        return;
      }
      token.current = next.token;
      setPreview(next);
      setChosen((next.skills.find((skill) => !skill.problem) ?? next.skills[0])?.folder ?? null);
    } catch (cause) {
      running.current = null;
      if (alive.current) setError(errorMessage(cause));
    } finally {
      if (alive.current) setPhase({ kind: "idle" });
    }
  };

  const skill = preview?.skills.find((item) => item.folder === chosen) ?? null;
  const installable = !!skill && !skill.problem && agents.size > 0 && phase.kind === "idle";

  const install = async () => {
    if (!preview || !skill || !installable) return;
    setPhase({ kind: "installing" });
    setError(null);
    // The backend removes the download whatever happens.
    token.current = null;
    try {
      const written = await skills.install(preview.token, skill.folder, [...agents]);
      if (!alive.current) return;
      setInstalled(written);
      setPreview(null);
      onInstalled();
    } catch (cause) {
      if (!alive.current) return;
      setError(errorMessage(cause));
      setPreview(null);
    } finally {
      if (alive.current) setPhase({ kind: "idle" });
    }
  };

  const toggle = (agent: SkillInstallAgent, on: boolean) =>
    setAgents((current) => {
      const next = new Set(current);
      if (on) next.add(agent);
      else next.delete(agent);
      return next;
    });

  const busy = phase.kind !== "idle";

  return (
    <Dialog open onOpenChange={(open) => { if (!open && phase.kind !== "installing") onClose(); }}>
      <DialogContent
        width="max-w-[38rem]"
        overlayClassName="bg-black/50 backdrop-blur-[2px]"
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto scrollbar-thin rounded-[24px] border-0 bg-popover p-6 shadow-[0_24px_80px_rgba(0,0,0,0.48),inset_0_0_0_0.5px_var(--border)]"
        data-testid="install-skill-dialog"
      >
        <DialogHeader>
          <DialogTitle>Install a skill from git</DialogTitle>
          <DialogDescription>
            The repository is downloaded to a private folder on {thisComputer}, checked, and removed afterwards. Nothing is installed until you choose Install.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div>
            <label htmlFor="install-skill-url" className="mb-1 block text-xs text-muted-foreground">Repository URL (https://)</label>
            <input
              id="install-skill-url"
              autoFocus
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && void runPreview()}
              placeholder="https://github.com/owner/skills"
              disabled={busy}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className={FIELD}
            />
          </div>
          <div>
            <label htmlFor="install-skill-folder" className="mb-1 block text-xs text-muted-foreground">Folder in the repository (optional)</label>
            <input
              id="install-skill-folder"
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && void runPreview()}
              placeholder="The root and skills/* are looked in when empty"
              disabled={busy}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className={FIELD}
            />
          </div>

          {phase.kind === "previewing" && (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-3.5" /> Downloading and checking the repository…
            </div>
          )}
          {error && <p role="alert" className="whitespace-pre-wrap break-words rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}
          {installed && (
            <p role="status" className="break-words rounded-md bg-well px-3 py-2 text-xs text-muted-foreground">
              Installed to <span className="font-mono">{installed.map((item) => item.path).join(", ")}</span>.
              {installed.some((item) => item.backup) && <> The skill there before was backed up to <span className="font-mono">{installed.flatMap((item) => (item.backup ? [item.backup] : [])).join(", ")}</span>.</>}
              {" "}Agents pick it up in new tabs.
            </p>
          )}

          {preview && (
            <>
              {preview.skills.length > 1 && (
                <div role="radiogroup" aria-label="Skills in this repository" className="flex flex-wrap gap-1.5">
                  {preview.skills.map((item) => (
                    <button
                      key={item.folder}
                      type="button"
                      role="radio"
                      aria-checked={item.folder === chosen}
                      onClick={() => setChosen(item.folder)}
                      className={cn(
                        "flex h-6 items-center rounded-full border px-2 text-2xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                        item.folder === chosen ? "border-ring/50 bg-selected text-foreground" : "border-hairline-strong bg-veil-card text-muted-foreground hover:bg-veil-raised",
                        item.problem && "text-destructive",
                      )}
                    >
                      {item.name}
                    </button>
                  ))}
                </div>
              )}
              {skill && <SkillSummary skill={skill} agents={agents} onToggle={toggle} disabled={busy} />}
            </>
          )}
        </div>

        <DialogFooter>
          {phase.kind === "previewing" ? (
            <Button
              variant="secondary"
              className="rounded-full"
              onClick={() =>
                void Promise.resolve(skills.installCancel(phase.id)).catch((cause) => {
                  if (alive.current) setError(`Couldn't cancel the download: ${errorMessage(cause)}`);
                })
              }
            >
              Cancel download
            </Button>
          ) : (
            <>
              <Button variant="ghost" className="rounded-full" disabled={phase.kind === "installing"} onClick={onClose}>{installed ? "Done" : "Cancel"}</Button>
              {preview ? (
                <Button variant="accent" className="rounded-full px-4" disabled={!installable} onClick={() => void install()}>
                  {phase.kind === "installing" ? "Installing…" : "Install"}
                </Button>
              ) : (
                <Button variant="accent" className="rounded-full px-4" disabled={!url.trim() || busy} onClick={() => void runPreview()}>Preview</Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SkillSummary({ skill, agents, onToggle, disabled }: { skill: RepoSkill; agents: Set<SkillInstallAgent>; onToggle: (agent: SkillInstallAgent, on: boolean) => void; disabled: boolean }) {
  return (
    <section className="flex flex-col gap-2 rounded-lg bg-raised p-3 hairline" data-testid="install-skill-preview">
      <div>
        <div className="flex items-baseline gap-2">
          <h3 className="font-mono text-sm font-semibold">{skill.name}</h3>
          <span className="truncate text-2xs text-faint">{skill.folder ? `${skill.folder}/` : "repository root"}</span>
        </div>
        {skill.description && <p className="mt-0.5 text-xs text-muted-foreground">{skill.description}</p>}
      </div>
      {skill.problem ? (
        <p role="alert" className="break-words text-xs text-destructive">Can’t install this skill: {skill.problem}</p>
      ) : (
        <>
          {skill.hasExecutables && (
            <p className="flex items-start gap-1.5 text-xs text-warning" data-testid="install-skill-executables">
              <TriangleAlert aria-hidden className="mt-[2px] size-3.5 shrink-0" />
              This skill holds executable files. Read them before an agent runs this skill.
            </p>
          )}
          <div>
            <div className="mb-1 flex text-2xs uppercase tracking-wide text-faint">
              <span className="flex-1">{skill.files.length} {skill.files.length === 1 ? "file" : "files"}</span>
              <span>{formatBytes(skill.totalBytes)}</span>
            </div>
            <ul aria-label="Files" className="max-h-40 overflow-y-auto rounded-md bg-well px-2 py-1 font-mono text-2xs scrollbar-thin">
              {skill.files.map((file) => (
                <li key={file.path} className="flex gap-2 py-0.5">
                  <span className="min-w-0 flex-1 truncate" title={file.path}>{file.path}</span>
                  {file.executable && <span className="shrink-0 text-warning">executable</span>}
                  <span className="shrink-0 tabular-nums text-faint">{formatBytes(file.bytes)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-col gap-1.5">
            {skill.targets.map((target) => (
              <div key={target.agent}>
                <Checkbox label={`Install for ${AGENT_LABEL[target.agent]}`} checked={agents.has(target.agent)} disabled={disabled} onChange={(on) => onToggle(target.agent, on)}>
                  <span className="text-foreground">{AGENT_LABEL[target.agent]}</span>
                  <span className="font-mono text-faint">{target.path}</span>
                </Checkbox>
                {target.exists && (
                  <p className="ml-5 text-2xs text-warning">
                    {AGENT_LABEL[target.agent]} already has a skill named {skill.name}. It is backed up{target.backup && <> to <span className="font-mono">{target.backup}</span></>} and then replaced.
                  </p>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
