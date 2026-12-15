import { isAbsolute } from "@/lib/paths";
import { useEffect, useState, type ReactNode } from "react";
import { BookOpen, Globe, Pencil, Plus, Search, Trash2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  acpRegistry,
  customAgents,
  errorMessage,
  type AcpRegistryEntry,
  type CustomAgent,
  type CustomAgentDraft,
  type CustomAgentListed,
} from "@/lib/api";
import { cn } from "@/lib/cn";
import { refreshHarnesses } from "@/lib/sessions";
import type { HarnessInfo } from "@/types/session";

/** Every custom ACP agent's id starts with this (`harness::custom::PREFIX`). */
export const CUSTOM_AGENT_PREFIX = "acp:";

export function isCustomAgent(id: string): boolean {
  return id.startsWith(CUSTOM_AGENT_PREFIX);
}

/** The variables TerminalX sets for every tab itself; an agent cannot set them. */
const RESERVED_VARIABLES = ["RACCOON_SESSION_ID", "RACCOON_TAB_ID", "TERMINALX_NEXT_SOCKET", "TERMINALX_NEXT_TOKEN", "RACCOON_HOOK_TOKEN", "TERMINALX_HOME", "RACCOON_HOME", "PATH", "TERMINALX_PORT", "TERMINALX_PORTS"];
/** The agents TerminalX has built in: a custom agent cannot take their names. */
const BUILT_IN_NAMES = [
  "Claude Code", "Codex", "Antigravity", "Cursor", "OpenCode", "Pi", "omp",
  "Grok Build", "Gemini CLI", "GitHub Copilot", "Kiro", "Hermes Agent",
  "Goose", "Cline", "Devin", "Kimi", "Kilo Code", "Qwen Code", "Droid",
  "Auggie", "MiMo", "CodeBuddy", "dsh", "fx",
];
const MAX_NAME = 40;
// The approval shows every argument in full, so there are at most 12, each at most 200 characters.
const MAX_ARGS = 12;
const MAX_ARG = 200;
const MAX_ENV = 32;
const MAX_ENV_NAME = 128;
const MAX_ENV_VALUE = 4096;

/** What the dialog's fields hold: arguments and variables one per line. */
export interface CustomAgentFields {
  name: string;
  command: string;
  args: string;
  env: string;
}

const isFullPath = isAbsolute;

/** The agent to send, or what is wrong with the fields. The app checks it again before it asks for approval. */
export function readFields(fields: CustomAgentFields, id?: string): { draft: CustomAgentDraft } | { error: string } {
  const name = fields.name.trim();
  if (!name) return { error: "Give the agent a name." };
  if ([...name].length > MAX_NAME) return { error: `Keep the name to ${MAX_NAME} characters or fewer.` };
  if (BUILT_IN_NAMES.some((builtIn) => builtIn.toLowerCase() === name.toLowerCase())) return { error: `${name} is the name of an agent TerminalX has built in. Choose another.` };
  const command = fields.command.trim();
  if (!command) return { error: "Enter the full path to the agent's program." };
  if (!isFullPath(command)) return { error: `${command} is not a full path.` };
  const args = fields.args.split("\n").map((line) => line.trim()).filter(Boolean);
  if (args.length > MAX_ARGS) return { error: `An agent can have at most ${MAX_ARGS} arguments, so that all of them can be shown for approval.` };
  if (args.some((arg) => [...arg].length > MAX_ARG)) return { error: `Keep each argument to ${MAX_ARG} characters, so that it can be shown in full for approval.` };
  const env: Record<string, string> = {};
  for (const line of fields.env.split("\n")) {
    if (!line.trim()) continue;
    const at = line.indexOf("=");
    if (at < 0) return { error: `Write each variable as NAME=value: ${line.trim()}` };
    const key = line.slice(0, at).trim();
    if (key.length > MAX_ENV_NAME) return { error: `Keep each variable's name to ${MAX_ENV_NAME} characters.` };
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { error: `${key || "(empty)"} is not a variable name: use letters, digits and _, not starting with a digit.` };
    if (RESERVED_VARIABLES.some((own) => own.toUpperCase() === key.toUpperCase())) return { error: `${key} is set by TerminalX for every tab, so an agent cannot set it.` };
    if (Object.keys(env).some((other) => other.toUpperCase() === key.toUpperCase())) return { error: `${key} is given twice.` };
    const value = line.slice(at + 1);
    if ([...value].length > MAX_ENV_VALUE) return { error: `Keep the value of ${key} to ${MAX_ENV_VALUE} characters.` };
    env[key] = value;
  }
  if (Object.keys(env).length > MAX_ENV) return { error: `An agent can have at most ${MAX_ENV} variables.` };
  return { draft: { ...(id ? { id } : {}), name, command, args, env } };
}

const field = "w-full rounded-md border border-hairline bg-background px-2.5 font-mono text-xs outline-none placeholder:text-faint focus:ring-2 focus:ring-ring/40";

/** Add an ACP agent, or change `agent`. Saving asks for approval in a system dialog; nothing is saved without it. */
export function CustomAgentDialog({ agent, onClose, onSaved }: {
  agent?: CustomAgent;
  onClose: () => void;
  onSaved: (agent: CustomAgent) => void;
}) {
  const [fields, setFields] = useState<CustomAgentFields>(() => ({
    name: agent?.name ?? "",
    command: agent?.command ?? "",
    args: agent?.args.join("\n") ?? "",
    env: agent ? Object.entries(agent.env).map(([key, value]) => `${key}=${value}`).join("\n") : "",
  }));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const change = (key: keyof CustomAgentFields) => (value: string) => setFields((before) => ({ ...before, [key]: value }));
  const save = async () => {
    if (saving) return;
    const read = readFields(fields, agent?.id);
    if ("error" in read) { setError(read.error); return; }
    setError(null);
    setSaving(true);
    try {
      const saved = await customAgents.save(read.draft);
      if (!saved) { setError("Not approved, so nothing was saved."); return; }
      await refreshHarnesses();
      onSaved(saved);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
    <DialogContent width="max-w-[32rem]" className="p-0">
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <div className="flex flex-col gap-4 px-5 pt-5">
          <div>
            <DialogTitle className="text-sm font-semibold">{agent ? `Edit ${agent.name}` : "Add an ACP agent"}</DialogTitle>
            <DialogDescription className="mt-1 text-xs text-muted-foreground">
              A program that speaks the Agent Client Protocol over stdin and stdout. It runs with your permissions, so TerminalX asks you to approve it before saving.
            </DialogDescription>
          </div>
          <Field label="Name">
            <input aria-label="Name" className={cn(field, "h-8 font-sans")} value={fields.name} autoFocus spellCheck={false} onChange={(e) => change("name")(e.target.value)} />
          </Field>
          <Field label="Command" hint="The program's full path.">
            <input aria-label="Command" className={cn(field, "h-8")} value={fields.command} placeholder="/usr/local/bin/my-agent" spellCheck={false} autoCapitalize="off" autoCorrect="off" onChange={(e) => change("command")(e.target.value)} />
          </Field>
          <Field label="Arguments" hint="One per line.">
            <textarea aria-label="Arguments" rows={3} className={cn(field, "resize-none py-2 leading-5")} value={fields.args} placeholder="acp" spellCheck={false} onChange={(e) => change("args")(e.target.value)} />
          </Field>
          <Field label="Variables" hint="NAME=value, one per line. Values are saved in TerminalX's settings file. Don't put secrets here. Variables such as NODE_OPTIONS can make a program run other code.">
            <textarea aria-label="Variables" rows={3} className={cn(field, "resize-none py-2 leading-5")} value={fields.env} placeholder="MY_AGENT_TOKEN=…" spellCheck={false} onChange={(e) => change("env")(e.target.value)} />
          </Field>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </div>
        <div className="mt-4 flex items-center justify-end gap-2 border-t border-hairline px-5 py-3">
          <Button size="sm" variant="outline" type="button" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button size="sm" type="submit" disabled={saving}>{saving ? <ProcessingMark size="icon" tone="current" decorative /> : null} Save…</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div className="flex flex-col gap-1.5">
    <span className="text-xs font-medium">{label}</span>
    {children}
    {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
  </div>;
}

/** Settings → Agents: "Add an ACP agent…", while Settings → Experimental → Custom ACP agents is on. */
export function AddAcpAgentButton({ onAdded }: { onAdded: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="xs" variant="ghost" className="text-xs" onClick={() => setOpen(true)}><Plus /> Add an ACP agent…</Button>
    {open && <CustomAgentDialog onClose={() => setOpen(false)} onSaved={(agent) => { setOpen(false); onAdded(agent.id); }} />}
  </>;
}

/** A custom agent's tab: what it runs, and Edit and Remove. */
export function CustomAgentDetails({ harness }: { harness: HarnessInfo }) {
  const [agent, setAgent] = useState<CustomAgentListed | null>(null);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    customAgents.list()
      .then((all) => live && setAgent(all.find((one) => one.id === harness.id) ?? null))
      .catch((e) => live && setError(errorMessage(e)));
    return () => { live = false; };
  }, [harness.id]);
  // An agent changed in the settings file, or never approved, does not start until it is approved again.
  const approve = async () => {
    if (!agent) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await customAgents.save({ id: agent.id, name: agent.name, command: agent.command, args: agent.args, env: agent.env });
      if (!saved) { setError("Not approved, so it still does not start."); return; }
      setAgent({ ...saved, approved: true });
      await refreshHarnesses();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await customAgents.remove(harness.id);
      setRemoving(false);
      await refreshHarnesses();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const variables = agent ? Object.keys(agent.env) : [];
  return <div className="mt-2" data-testid="custom-agent">
    {agent && !agent.approved && <div role="note" className="mb-2 flex items-center gap-2 text-xs text-warning">
      <span className="min-w-0">Not approved — approve it again. It changed since you approved it, or was never approved here, so it does not start.</span>
      <Button size="xs" variant="outline" className="ml-auto shrink-0" disabled={busy} onClick={() => void approve()}>Approve…</Button>
    </div>}
    {agent && <dl className="rounded-lg border border-hairline">
      <Row label="Command"><span className="font-mono text-xs">{agent.command}</span></Row>
      <Row label="Arguments"><span className="font-mono text-xs">{agent.args.length ? agent.args.join(" ") : "None"}</span></Row>
      <Row label="Variables"><span className="font-mono text-xs">{variables.length ? variables.join(", ") : "None"}</span></Row>
    </dl>}
    <div className="mt-2 flex items-center gap-2">
      <Button size="sm" variant="outline" disabled={!agent || busy} onClick={() => setEditing(true)}><Pencil /> Edit…</Button>
      <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => setRemoving(true)}>
        {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Trash2 />} Remove
      </Button>
    </div>
    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    {editing && agent && <CustomAgentDialog agent={agent} onClose={() => setEditing(false)} onSaved={(saved) => { setEditing(false); setAgent({ ...saved, approved: true }); }} />}
    <ConfirmDialog open={removing} title={`Remove ${harness.name}?`} action="Remove" destructive busy={busy}
      onAction={() => void remove()} onCancel={() => setRemoving(false)}>
      Tabs on this agent will no longer start. Their conversations stay.
    </ConfirmDialog>
  </div>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid min-h-8 grid-cols-[150px_1fr] items-center border-b border-hairline px-3 py-1.5 text-xs last:border-0">
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="break-all">{children}</dd>
  </div>;
}

/** Settings → Agents: browse built-in & official ACP Registry harnesses (including OpenRouter-capable agents). */
export function AcpRegistryButton({ onSelectBuiltIn }: { onSelectBuiltIn: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<AcpRegistryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    setError(null);
    acpRegistry
      .list(true)
      .then((list) => {
        if (live) setEntries(list);
      })
      .catch((e) => {
        if (live) setError(errorMessage(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = entries.filter(
    (e) =>
      !q ||
      e.name.toLowerCase().includes(q) ||
      e.id.toLowerCase().includes(q) ||
      e.description.toLowerCase().includes(q) ||
      (q.includes("openrouter") && e.supportsOpenrouter),
  );

  return (
    <>
      <Button size="xs" variant="ghost" className="text-xs" onClick={() => setOpen(true)}>
        <Globe /> ACP Registry
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent width="max-w-[38rem]" className="p-0">
          <div className="px-5 pt-5">
            <DialogTitle className="text-sm font-semibold">ACP Harness Registry</DialogTitle>
            <DialogDescription className="mt-1 text-xs text-muted-foreground">
              Built-in Multi-harness dialects (Antigravity, OpenCode, Pi, Grok, Gemini CLI, Copilot, Hermes, Goose, Cline, Devin) and official ACP Registry agents.
            </DialogDescription>
            <div className="relative mt-3">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
              <input
                aria-label="Search ACP harnesses"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search harnesses or type 'openrouter'…"
                className="h-8 w-full rounded-md border border-hairline bg-background pl-8 pr-2.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
              />
            </div>
          </div>
          <div className="mt-3 max-h-[24rem] overflow-y-auto scrollbar-thin border-t border-hairline px-5 py-2">
            {loading && (
              <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-3.5" /> Loading ACP Registry…
              </div>
            )}
            {error && <p className="py-2 text-xs text-destructive">{error}</p>}
            {!loading && filtered.length === 0 && (
              <p className="py-4 text-xs text-muted-foreground">No matching ACP harnesses found.</p>
            )}
            <div className="divide-y divide-hairline">
              {filtered.map((entry) => (
                <div key={entry.id} className="flex items-start gap-3 py-2.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium">{entry.name}</span>
                      <span className="font-mono text-2xs text-muted-foreground">
                        {entry.command} {entry.args.join(" ")}
                      </span>
                      {entry.supportsOpenrouter && (
                        <span className="rounded bg-accent/12 px-1.5 py-0.5 text-2xs font-medium text-accent">
                          OpenRouter
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-2xs text-muted-foreground">{entry.description}</p>
                    {entry.installHint && (
                      <p className="mt-1 truncate font-mono text-2xs text-faint">{entry.installHint}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {entry.homepage && (
                      <Button size="xs" variant="ghost" onClick={() => void openExternalWebUrl(entry.homepage!)}>
                        <BookOpen />
                      </Button>
                    )}
                    {entry.builtIn && (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          onSelectBuiltIn(entry.id);
                          setOpen(false);
                        }}
                      >
                        Open
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="flex justify-end border-t border-hairline px-5 py-3">
            <Button size="sm" variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
