import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/page";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { chordOf } from "@/lib/shortcuts";
import { attachProject, openLocalProject, startFailure, type ProjectStartDialog } from "@/lib/projectStart";

/** A text field of the dialog. */
export const PROJECT_FIELD = "tx-field h-9 w-full rounded-[10px] bg-transparent px-3 text-body outline-none placeholder:text-faint disabled:opacity-60";

const LEAD: Record<ProjectStartDialog, string> = {
  local: "A folder that is already on this computer.",
  github: "A copy of a repository, from GitHub or any address.",
  quick: "A new folder with its own Git repository, ready for a first session.",
};

/**
 * The one dialog that gets a project into the app: a folder that is here, a repository to clone, or a new one. Which of
 * them is a switch at its top, so whoever opened the wrong one is a press away from the right one.
 */
export function AddProjectDialog({ mode, onMode, onClose, children }: { mode: ProjectStartDialog; onMode: (mode: ProjectStartDialog) => void; onClose: () => void; children?: ReactNode }) {
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent width="max-w-[34rem]" data-testid={`start-${mode}-dialog`}
        // The field first, not the switch above it: most people came for the way in that is open.
        onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).querySelector<HTMLElement>("input")?.focus(); }}
        // From anywhere in it, the switch and the templates included, the main button's own keys.
        onKeyDown={(event) => {
          if (chordOf(event.nativeEvent) !== "mod+enter") return;
          event.preventDefault();
          event.currentTarget.querySelector<HTMLButtonElement>("[data-project-submit]")?.click();
        }}>
        <DialogHeader className="mb-4">
          <DialogTitle>Add a project</DialogTitle>
          <DialogDescription>{LEAD[mode]}</DialogDescription>
        </DialogHeader>
        <Segmented<ProjectStartDialog> aria-label="Where it comes from" className="mb-5 w-full" value={mode} onChange={onMode}
          options={[{ value: "local", label: "Open a folder" }, { value: "github", label: "Clone" }, { value: "quick", label: "New" }]} />
        {mode === "local" ? <LocalFolderForm onClose={onClose} /> : children}
      </DialogContent>
    </Dialog>
  );
}

function LocalFolderForm({ onClose }: { onClose: () => void }) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async (open: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // Nothing comes back when the reader left the folder picker: the dialog stays.
      if (await open()) onClose();
    } catch (cause) {
      setError(startFailure(cause).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (path.trim()) void add(() => attachProject(path.trim()));
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <div>
        <label htmlFor="start-local-path" className="mb-1.5 block text-body font-medium">Folder</label>
        <div className="flex items-center gap-2">
          <input id="start-local-path" autoFocus {...NO_AUTOCORRECT_INPUT_PROPS} value={path} onChange={(event) => setPath(event.target.value)} disabled={busy} placeholder="/path/to/project" className={`${PROJECT_FIELD} font-mono`} />
          <Button variant="secondary" className="h-9" disabled={busy} onClick={() => void add(openLocalProject)}>Choose…</Button>
        </div>
      </div>
      {error && <Notice tone="failed">{error}</Notice>}
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" data-project-submit="" variant="accent" disabled={!path.trim()} busy={busy}>Open</Button>
      </DialogFooter>
    </form>
  );
}
