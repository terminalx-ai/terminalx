import { useState, type ReactElement } from "react";
import { CalendarClock, Cpu, EllipsisVertical, FileText, Pause, Pencil, Play, Settings2, Trash2 } from "@/icons";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { AgentModelField } from "@/components/models/AgentModelField";
import { errorMessage } from "@/lib/api";
import { deleteBot, pauseBot, resumeBot, updateBot } from "@/lib/bots";
import { openBotInspector, showBotRoleMemory } from "@/lib/botsPage";
import { useModels } from "@/lib/models";
import { useSessionStore } from "@/lib/sessions";
import type { Bot } from "@/types/bots";

type Open = "agent" | "rename" | "delete" | null;

/**
 * What can be done with a bot now and then (PRO-478): pause it, its agent and model, a rename and a delete. On the
 * team page `places` adds the parts of the bot that are a press away once it is open. `onDeleted` is told once the bot
 * is gone, so the view showing it can leave. `trigger` opens it in place of ⋮: in a chat of the bot's that is its name,
 * since ⋮ there is the chat's own menu.
 */
export function BotMenu({ bot, onDeleted, places = false, trigger, onError }: { bot: Bot; onDeleted: () => void; places?: boolean; trigger?: ReactElement; onError?: (error: string | null) => void }) {
  const [open, setOpen] = useState<Open>(null);
  const turn = () => {
    (bot.paused ? resumeBot(bot.id) : pauseBot(bot.id)).then(() => onError?.(null), (cause) => onError?.(errorMessage(cause)));
  };
  const close = () => setOpen(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {trigger ?? (
            <Button variant="ghost" size="icon-sm" aria-label={`More for ${bot.name}`} data-testid="bot-menu">
              <EllipsisVertical />
            </Button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align={trigger ? "start" : "end"}>
          {places && (
            <>
              <DropdownMenuItem onSelect={() => openBotInspector(bot.id, "duties", "duties")} data-testid="bot-menu-duties"><CalendarClock /> Duties</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => showBotRoleMemory(bot.id)} data-testid="bot-menu-role"><FileText /> Role and memory</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openBotInspector(bot.id, "setup", "settings")} data-testid="bot-setup-open"><Settings2 /> Settings</DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {onError && (
            <DropdownMenuItem onSelect={turn} data-testid="bot-pause-toggle">
              {bot.paused ? <Play /> : <Pause />} {bot.paused ? "Resume" : "Pause"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setOpen("agent")} data-testid="bot-menu-agent"><Cpu /> Agent and model…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setOpen("rename")} data-testid="bot-menu-rename"><Pencil /> Rename…</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={() => setOpen("delete")} data-testid="bot-menu-delete"><Trash2 /> Delete…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {open === "agent" && <AgentDialog bot={bot} onClose={close} />}
      {open === "rename" && <RenameDialog bot={bot} onClose={close} />}
      {open === "delete" && <DeleteDialog bot={bot} onClose={close} onDeleted={onDeleted} />}
    </>
  );
}

/**
 * A dialog's save, and its failure shown so it can be acted on: a change that gives the bot more is confirmed by this
 * window, and a runtime that cannot verify it offers Restart runtime, after which the same save is tried again.
 */
function useSave(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ message: string; action: () => Promise<unknown> } | null>(null);
  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(null);
    action().then(onDone, (cause) => {
      setFailed({ message: errorMessage(cause), action });
      setBusy(false);
    });
  };
  const error = failed && (
    <div data-testid="bot-menu-error">
      <MachineHostError error={failed.message} onRestarted={() => run(failed.action)} onFailed={(message) => setFailed({ message, action: failed.action })} className="text-body" />
    </div>
  );
  return { busy, error, run };
}

function SmallDialog({ title, note, children, onClose, busy }: { title: string; note: string; children: React.ReactNode; onClose: () => void; busy: boolean }) {
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent width="max-w-[26rem]" className="p-5">
        {/* Clear of the Close button at the top right, however long the name. */}
        <DialogTitle className="mr-8 truncate text-body font-semibold" title={title}>{title}</DialogTitle>
        <DialogDescription className="mt-1 text-support leading-[1.4] text-muted-foreground">{note}</DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  );
}

const FIELD = "tx-field h-9 w-full min-w-0 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none disabled:opacity-60";

function AgentDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const harnesses = useSessionStore().harnesses;
  const [harness, setHarness] = useState(bot.harness);
  const [model, setModel] = useState(bot.model);
  const models = useModels();
  const { busy, error, run } = useSave(onClose);
  // The agent it has is offered even when this app does not list it (a newer app's), shown as it is.
  const agents = harnesses.some((value) => value.id === bot.harness) ? harnesses : [{ id: bot.harness, name: bot.harness, available: false }, ...harnesses];
  const save = () => run(() => updateBot(bot.id, harness === bot.harness ? { model } : { harness, model }));
  return (
    <SmallDialog title={`${bot.name}'s agent and model`} note="Its next conversation starts on these. One already running keeps the agent it has." onClose={onClose} busy={busy}>
      <form className="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); if (!busy) save(); }}>
        <div className="flex flex-col gap-1.5">
          <span className="text-body font-medium text-muted-foreground">Agent and model</span>
          {/* A bot's launch has no effort or Fast field: the picker offers neither here. A model belongs to the agent
              it was chosen for, so another agent starts on its own default. */}
          <AgentModelField
            testIdPrefix="bot-agent"
            disabled={busy}
            value={{ agent: harness, model, effort: "" }}
            onChange={(next) => {
              setHarness(next.agent);
              setModel(next.model);
            }}
            agents={agents}
            models={models}
            withEffort={false}
            defaultModelLabel="The agent's default model"
          />
        </div>
        {error}
        <div className="mt-1 flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" busy={busy} data-testid="bot-agent-save">Save</Button>
        </div>
      </form>
    </SmallDialog>
  );
}

function RenameDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const [name, setName] = useState(bot.name);
  const { busy, error, run } = useSave(onClose);
  const save = () => run(() => updateBot(bot.id, { name }));
  return (
    <SmallDialog title={`Rename ${bot.name}`} note="Its slug follows the name. Anything that keeps the bot keeps its id, which never changes." onClose={onClose} busy={busy}>
      <form className="mt-3 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); if (!busy && name.trim()) save(); }}>
        <input autoFocus spellCheck={false} maxLength={80} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} aria-label="Name" className={FIELD} data-testid="bot-rename-input" />
        {error}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" busy={busy} disabled={!name.trim()} data-testid="bot-rename-save">Rename</Button>
        </div>
      </form>
    </SmallDialog>
  );
}

function DeleteDialog({ bot, onClose, onDeleted }: { bot: Bot; onClose: () => void; onDeleted: () => void }) {
  const { busy, error, run } = useSave(() => { onClose(); onDeleted(); });
  return (
    <ConfirmDialog
      open
      title={`Delete ${bot.name}?`}
      action="Delete"
      destructive
      busy={busy}
      error={error}
      onAction={() => run(() => deleteBot(bot.id))}
      onCancel={onClose}
    >
      {`Every session working for ${bot.name} stops now. Its sessions go to the archive, where you can still read them; a session it started stays where it is, in plan mode. Its home folder, with its role and memory, goes to TerminalX's trash. Bots that report to ${bot.name} report to you.`}
    </ConfirmDialog>
  );
}
