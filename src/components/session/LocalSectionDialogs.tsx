import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { closeSectionDialog, editLocalSection, useLocalSections, type LocalSectionEdit } from "@/lib/localSections";
import { freeSectionName } from "@/lib/sidebarSections";

/**
 * The dialogs a sidebar section is made and edited in: create, rename, emoji and delete. Moving a session to a
 * section has none: it is a view of the command palette (PRO-401), and a row's own Move to section menu.
 */
export function LocalSectionDialogs() {
  const { dialog } = useLocalSections();
  return dialog ? <SectionDialog key={dialog.kind + ("section" in dialog ? dialog.section.id : "")} dialog={dialog} /> : null;
}

function SectionDialog({ dialog }: { dialog: NonNullable<ReturnType<typeof useLocalSections>["dialog"]> }) {
  const { sections } = useLocalSections();
  const section = "section" in dialog ? dialog.section : null;
  const [name, setName] = useState(section?.name ?? freeSectionName(sections));
  const [emoji, setEmoji] = useState(section?.emoji ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const kind = dialog.kind;
  const title = kind === "create" ? "Create section" : kind === "rename" ? "Rename section" : kind === "emoji" ? "Change emoji" : "Delete section";
  const close = () => { if (!pending.current) closeSectionDialog(); };
  const save = async () => {
    if (pending.current) return;
    const edit: LocalSectionEdit = kind === "create" ? { kind, name, emoji: emoji || null, sessionIds: dialog.sessionIds }
      : kind === "rename" ? { kind, id: dialog.section.id, name }
      : kind === "emoji" ? { kind, id: dialog.section.id, emoji: emoji || null }
      : { kind, id: dialog.section.id };
    pending.current = true;
    setBusy(true);
    setError(null);
    try { await editLocalSection(edit); closeSectionDialog(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { pending.current = false; setBusy(false); }
  };
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    <DialogContent width="max-w-[26rem]" onEscapeKeyDown={(event) => event.stopPropagation()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{kind === "delete" ? `Delete “${section?.name}”? Its sessions return to the main list. No sessions are deleted or archived.` : kind === "emoji" ? "Shown before the section’s name in the sidebar." : "Sessions from any of your projects, kept together in the sidebar."}</DialogDescription>
      </DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {(kind === "create" || kind === "rename") && <label className="block text-body font-medium">Name<TextField autoFocus aria-label="Section name" onFocus={(event) => event.target.select()} value={name} maxLength={60} disabled={busy} onChange={(event) => setName(event.target.value)} className="mt-1.5 font-normal" /></label>}
        {(kind === "create" || kind === "emoji") && <label className={cn("block text-body font-medium", kind === "create" && "mt-4")}>Emoji<TextField autoFocus={kind === "emoji"} aria-label="Emoji (optional)" placeholder="None" value={emoji} maxLength={32} disabled={busy} onChange={(event) => setEmoji(event.target.value)} className="mt-1.5 font-normal" /></label>}
        {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
        <DialogFooter><Button type="button" variant="ghost" disabled={busy} onClick={close}>Cancel</Button><Button type="submit" variant={kind === "delete" ? "danger" : "default"} disabled={busy || ((kind === "create" || kind === "rename") && !name.trim())}>{kind === "create" ? "Create" : kind === "delete" ? "Delete section" : "Save"}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
