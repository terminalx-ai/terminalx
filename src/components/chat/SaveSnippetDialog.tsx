import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { OnyxSelect } from "@/components/ui/select";
import { usePromptTextProps } from "@/lib/autocorrect";
import { getPrefs, type PromptSnippet } from "@/lib/prefs";
import { saveSnippet } from "@/lib/snippets";
import { showError } from "@/lib/errorToasts";
import { orgLabel, refreshSharedSetups, sharedSetupsApi, useOrganizationSnippets, useSharedSetupsOrg } from "@/lib/sharedSetups";

/** A snippet's name as it is typed after "/" or ";": lower case, words joined by dashes. */
export function snippetName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

/** A name from the prompt's first words, for the field to start with. */
function suggestedName(text: string): string {
  return snippetName(text.split(/\s+/).slice(0, 4).join(" ")) || "snippet";
}

/**
 * Keep a turn's prompt as a snippet (PRO-379 / PRO-238): named, stored under
 * `$TERMINALX_HOME/snippets`, and offered as `/name` and `;keyword` in the composer.
 */
export function SaveSnippetDialog({ prompt, editing, onClose }: { prompt: string; /** The saved snippet being changed, which may be renamed. */ editing?: PromptSnippet; onClose: () => void }) {
  const [name, setName] = useState(() => editing?.name ?? (prompt ? suggestedName(prompt) : ""));
  const [text, setText] = useState(prompt);
  const textProps = usePromptTextProps();
  const key = snippetName(name);
  const org = useSharedSetupsOrg();
  const orgSnippets = useOrganizationSnippets();
  // PRO-154 (design 03.32): who sees it. A snippet already saved on this computer stays there.
  const [scope, setScope] = useState<"me" | "org">("me");
  const [scopeHost, setScopeHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!scopeHost) return;
    const onNativeChange = (event: Event) => {
      const target = event.target as { value?: string } | null;
      if (target?.value === "org" || target?.value === "me") setScope(target.value);
    };
    scopeHost.addEventListener("change", onNativeChange);
    return () => scopeHost.removeEventListener("change", onNativeChange);
  }, [scopeHost]);
  const everyone = !!org && !editing && scope === "org";
  const [saving, setSaving] = useState(false);
  const taken = getPrefs().promptSnippets.find((snippet) => snippet.name === key && snippet.id !== editing?.id);
  const takenThere = everyone && orgSnippets.some((snippet) => snippet.keyword === key);
  const saveForEveryone = async () => {
    if (!org || !key || !text.trim() || takenThere) return;
    setSaving(true);
    try {
      await sharedSetupsApi.createSnippet(org.id, { name: key, keyword: key, body: text.trim() });
      void refreshSharedSetups(org.id);
      onClose();
    } catch (error) {
      showError(`Couldn't save /${key} for ${org.name}`, error);
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    if (everyone) { void saveForEveryone(); return; }
    if (!key || !text.trim()) return;
    void saveSnippet({
      id: editing?.id ?? taken?.id,
      name: editing?.title?.trim() || key,
      keyword: key,
      body: text.trim(),
    });
    onClose();
  };
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Save the prompt as a snippet</DialogTitle>
        <DialogDescription>Type / and its name in the composer to put this text in again.</DialogDescription>
      </DialogHeader>
      <form className="my-4 space-y-3 text-sm" onSubmit={(event) => { event.preventDefault(); save(); }}>
        <label className="block space-y-1">
          <span className="text-xs text-muted-foreground">Name</span>
          <div className="flex items-center rounded-md border border-border-control bg-background px-3 focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/30">
            <span className="font-mono text-muted-foreground">/</span>
            <input autoFocus className="w-full bg-transparent py-2 font-mono outline-none" value={name} maxLength={40} autoComplete="off" spellCheck={false}
              onChange={(event) => setName(event.target.value)} aria-describedby="snippet-name-hint" />
          </div>
          <span id="snippet-name-hint" className="block text-xs text-muted-foreground">{!key ? "Give it a name." : everyone ? (takenThere ? `/${key} is taken in ${org!.name}.` : `Saved to ${org!.name} as /${key}.`) : taken ? `Replaces the snippet /${key}.` : `Saved as /${key}.`}</span>
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-muted-foreground">Text</span>
          <textarea {...textProps} className="max-h-60 min-h-24 w-full resize-y rounded-md border border-border-control bg-background px-3 py-2 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30" value={text} onChange={(event) => setText(event.target.value)} />
        </label>
        {org && !editing && (
          <div ref={setScopeHost} className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-muted-foreground">Visible to</span>
            <OnyxSelect
              variant="field"
              aria-label="Visible to"
              value={scope}
              onValueChange={(next) => setScope(next === "org" ? "org" : "me")}
              options={[
                { value: "me", label: "Only me" },
                { value: "org", label: `Everyone at ${orgLabel(org.name)}` },
              ]}
              className="h-8 min-w-[12rem] text-sm"
            />
          </div>
        )}
        {org && !editing && <p className="text-xs text-muted-foreground">{everyone ? "Shows in every member’s picker. You and admins can change or delete it." : "Saved on this computer."}</p>}
        <button type="submit" hidden />
      </form>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button disabled={!key || !text.trim() || saving || takenThere} onClick={save}>{everyone ? "Save for everyone" : taken ? "Replace snippet" : "Save snippet"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
