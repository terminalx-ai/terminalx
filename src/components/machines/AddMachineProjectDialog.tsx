import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { MachineClone, MachineFolder, MachineProject, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { CLONE_POLL_MS, cloneDestination, cloneEndText, cloneProgressText, folderSummary } from "@/lib/machineProjects";
import type { PairedMachine } from "@/types/machines";
import { MachineFolderBrowser, useMachineFolders } from "./MachineFolderBrowser";

type AddTab = "folder" | "clone";

/**
 * Add a project on a machine from this computer (screen 21.11, PRO-351,
 * `machine/6`): a folder already on the machine, browsed there, or a
 * repository cloned there. The Clone tab, its progress and its errors have
 * no screen of their own; they are built from 21.11's parts.
 */
export function AddMachineProjectDialog({
  machine,
  client,
  onClose,
  onAdded,
}: {
  machine: PairedMachine;
  client: WorkspaceRpcClient;
  onClose: () => void;
  onAdded?: (project: MachineProject) => void;
}) {
  const [tab, setTab] = useState<AddTab>("folder");
  const [cloning, setCloning] = useState(false);
  // The folder last listed in either tab: the other tab opens there.
  const [browsed, setBrowsed] = useState<string | undefined>(undefined);
  // A clone under way when the dialog closes is stopped: nothing would follow it here.
  const stopClone = useRef<(() => void) | null>(null);
  const tabRefs = useRef<Record<AddTab, HTMLButtonElement | null>>({ folder: null, clone: null });
  const where = machine.hasWindow === false ? "the server" : machine.name;
  const tabs: { value: AddTab; label: string }[] = [
    { value: "folder", label: "Folder already there" },
    { value: "clone", label: "Clone from GitHub" },
  ];
  const close = () => {
    stopClone.current?.();
    onClose();
  };
  const added = (project: MachineProject) => {
    onAdded?.(project);
    onClose();
  };
  const onTabKey = (event: KeyboardEvent) => {
    if (cloning || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
    event.preventDefault();
    const next: AddTab = tab === "folder" ? "clone" : "folder";
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent width="max-w-[560px]" data-testid="add-machine-project">
        <DialogHeader>
          <DialogTitle className="truncate pe-8 text-heading font-semibold">Add a project on {machine.name}</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">New sessions make their worktrees next to it, on {where}. Only folder names are read, and only while you browse.</DialogDescription>
        </DialogHeader>
        <div>
          <div role="tablist" aria-label="How to add the project" className="inline-flex max-w-full gap-0.5 rounded-[10px] bg-(--control) p-0.5" onKeyDown={onTabKey}>
            {tabs.map((t) => (
              <button
                key={t.value}
                ref={(el) => {
                  tabRefs.current[t.value] = el;
                }}
                type="button"
                role="tab"
                id={`add-machine-project-tab-${t.value}`}
                aria-selected={tab === t.value}
                aria-controls={`add-machine-project-panel-${t.value}`}
                tabIndex={tab === t.value ? 0 : -1}
                disabled={cloning && tab !== t.value}
                onClick={() => setTab(t.value)}
                className={cn(
                  "flex h-6.5 min-w-0 items-center rounded-[8px] px-3 text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 disabled:opacity-50",
                  tab === t.value ? "bg-(--surface-thumb) text-foreground shadow-button" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="truncate">{t.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div role="tabpanel" id={`add-machine-project-panel-${tab}`} aria-labelledby={`add-machine-project-tab-${tab}`}>
          {tab === "folder" ? (
            <FolderTab machine={machine} client={client} onClose={close} onAdded={added} startAt={browsed} onListed={setBrowsed} />
          ) : (
            <CloneTab machine={machine} client={client} onClose={close} onAdded={added} onCloning={setCloning} stopRef={stopClone} startAt={browsed} onListed={setBrowsed} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 21.11's own tab: browse the machine's folders and add the chosen one. */
function FolderTab({
  machine,
  client,
  onClose,
  onAdded,
  startAt,
  onListed,
}: {
  machine: PairedMachine;
  client: WorkspaceRpcClient;
  onClose: () => void;
  onAdded: (project: MachineProject) => void;
  startAt?: string;
  onListed?: (path: string) => void;
}) {
  const folders = useMachineFolders(client, startAt, onListed);
  const [chosen, setChosen] = useState<MachineFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      onAdded(await client.addMachineProject(chosen.path));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <>
      <div className="grid gap-4 pt-4">
        <MachineFolderBrowser
          folders={folders}
          selected={chosen?.path ?? null}
          onSelect={(folder) => {
            setChosen(folder);
            setError(null);
          }}
          mode="project"
          machineName={machine.name}
          disabled={busy}
        />
        {error && (
          <p role="alert" className="text-body text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter className="flex-nowrap items-center">
        <div className="min-w-0 flex-1" data-testid="add-machine-project-choice" aria-live="polite">
          {chosen ? (
            <>
              <div className="truncate font-mono text-code" title={chosen.path}>
                {chosen.path}
              </div>
              <div className="truncate text-support text-faint">{folderSummary(chosen)}</div>
            </>
          ) : (
            <div className="text-support text-muted-foreground">Choose a folder to add.</div>
          )}
        </div>
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button busy={busy} disabled={!chosen} onClick={() => void add()}>Add project</Button>
      </DialogFooter>
    </>
  );
}

/**
 * Clone a repository onto the machine: a repository (`owner/name` or a
 * URL), and the folder it goes in, picked with the same path bar and list.
 * The clone answers at once; its status is asked every second until it ends.
 */
function CloneTab({
  machine,
  client,
  onClose,
  onAdded,
  onCloning,
  stopRef,
  startAt,
  onListed,
}: {
  machine: PairedMachine;
  client: WorkspaceRpcClient;
  onClose: () => void;
  onAdded: (project: MachineProject) => void;
  onCloning: (cloning: boolean) => void;
  stopRef: { current: (() => void) | null };
  startAt?: string;
  onListed?: (path: string) => void;
}) {
  const folders = useMachineFolders(client, startAt, onListed);
  const [repository, setRepository] = useState("");
  const [parentFolder, setParentFolder] = useState<MachineFolder | null>(null);
  const [starting, setStarting] = useState(false);
  const [clone, setClone] = useState<MachineClone | null>(null);
  const [error, setError] = useState<string | null>(null);
  const following = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = starting || clone?.state === "cloning";

  const parent = parentFolder?.path ?? folders.listing?.path ?? null;
  const destination = parent ? cloneDestination(parent, repository) : null;

  const stopFollowing = () => {
    following.current++;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  useEffect(() => onCloning(running), [running, onCloning]);

  // Closing the dialog during a clone stops it on the machine: nothing would follow it here.
  const cloningId = useRef<string | null>(null);
  useEffect(() => {
    const stop = () => {
      following.current++;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      const id = cloningId.current;
      cloningId.current = null;
      if (id) void client.cancelClone(id).catch(() => undefined);
    };
    stopRef.current = stop;
    return () => {
      stop();
      stopRef.current = null;
    };
  }, [client, stopRef]);

  const follow = (next: MachineClone, mine: number) => {
    if (mine !== following.current) return;
    setClone(next);
    cloningId.current = next.state === "cloning" ? next.cloneId : null;
    if (next.state === "done") {
      stopFollowing();
      if (next.project) onAdded(next.project);
      else setError(`The clone finished, but ${machine.name} did not add it as a project.`);
      return;
    }
    if (next.state !== "cloning") {
      stopFollowing();
      setError(cloneEndText(next));
      return;
    }
    timer.current = setTimeout(() => {
      client.cloneStatus(next.cloneId).then(
        (status) => follow(status, mine),
        (e: unknown) => {
          if (mine !== following.current) return;
          stopFollowing();
          setClone(null);
          setError(errorMessage(e));
        },
      );
    }, CLONE_POLL_MS);
  };

  const start = async () => {
    if (!parent || !destination) return;
    stopFollowing();
    const mine = following.current;
    setStarting(true);
    setError(null);
    setClone(null);
    try {
      const started = await client.cloneMachineProject(repository.trim(), parent);
      setStarting(false);
      follow(started, mine);
    } catch (e) {
      setStarting(false);
      if (mine === following.current) setError(errorMessage(e));
    }
  };

  const cancel = async () => {
    if (!clone || clone.state !== "cloning") return;
    stopFollowing();
    cloningId.current = null;
    try {
      const ended = await client.cancelClone(clone.cloneId);
      setClone(ended);
      setError(cloneEndText(ended));
    } catch (e) {
      setClone(null);
      setError(errorMessage(e));
    }
  };

  return (
    <>
      <div className="grid gap-4 pt-4">
        <div className="grid gap-1.5">
          <label htmlFor="machine-clone-repository" className="text-body font-medium">
            Repository
          </label>
          <input
            id="machine-clone-repository"
            autoFocus
            value={repository}
            disabled={running}
            spellCheck={false}
            autoComplete="off"
            placeholder="owner/name or a repository URL"
            onChange={(event) => {
              setRepository(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && destination && !running) void start();
            }}
            className="tx-field h-8 w-full min-w-0 rounded-[10px] bg-transparent px-3 font-mono text-code outline-none placeholder:font-sans placeholder:text-faint disabled:opacity-60"
          />
          <p className="text-support text-faint">Cloned with {machine.name}’s own Git sign-in.</p>
        </div>
        <div className="grid gap-1.5">
          <div className="text-body font-medium" id="machine-clone-destination">
            Destination folder
          </div>
          <MachineFolderBrowser folders={folders} selected={parentFolder?.path ?? null} onSelect={setParentFolder} mode="destination" machineName={machine.name} disabled={running} />
        </div>
        {clone?.state === "cloning" && (
          <div className="grid gap-1.5" data-testid="machine-clone-progress">
            <div className="flex items-center gap-2 text-support text-muted-foreground" role="status">
              <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">{cloneProgressText(clone)}</span>
            </div>
            <div
              className="h-1 overflow-hidden rounded-full bg-(--control)"
              role="progressbar"
              aria-label="Clone progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={typeof clone.percent === "number" ? Math.round(clone.percent) : undefined}
            >
              <div className="h-full rounded-full bg-info transition-[width]" style={{ width: `${Math.max(2, Math.min(100, clone.percent ?? 0))}%` }} />
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="break-words text-body text-destructive" data-testid="machine-clone-error">
            {error}
          </p>
        )}
      </div>
      <DialogFooter className="flex-nowrap items-center">
        <div className="min-w-0 flex-1" data-testid="add-machine-project-choice" aria-live="polite">
          {destination ? (
            <>
              <div className="truncate font-mono text-code" title={destination}>
                {destination}
              </div>
              <div className="truncate text-support text-faint">A new folder, added as a project once the clone is whole</div>
            </>
          ) : (
            <div className="text-support text-muted-foreground">Type a repository to clone.</div>
          )}
        </div>
        <Button variant="ghost" disabled={starting} onClick={() => (clone?.state === "cloning" ? void cancel() : onClose())}>
          Cancel
        </Button>
        <Button busy={running} disabled={!destination} onClick={() => void start()}>Clone</Button>
      </DialogFooter>
    </>
  );
}
