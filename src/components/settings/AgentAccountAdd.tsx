import { useState } from "react";
import { ThisComputer, secretStoreShort } from "@/lib/platform";
import { Eye, EyeOff } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented, TextField } from "@/components/ui/controls";
import { WithTooltip } from "@/components/ui/tooltip";
import { agentAccounts, type AgentAccount, type AgentAccountAgent, type AgentAccounts } from "@/lib/agentAccounts";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { SignInProgress, signInMessage, useAccountSignIn } from "./AgentAccountSignIn";

/** What adding an account of each agent says, per kind. */
const SUBSCRIPTION: Record<AgentAccountAgent, { title: string; how: string }> = {
  claude: { title: "Claude subscription", how: `Claude Code signs in with claude.ai in your browser, into a folder of its own. ${ThisComputer}'s login stays as it is.` },
  codex: { title: "ChatGPT", how: `Codex signs in with ChatGPT using a code you enter in your browser, into a folder of its own. ${ThisComputer}'s login stays as it is.` },
};
const KEY_LABEL: Record<AgentAccountAgent, string> = { claude: "Anthropic API key", codex: "OpenAI API key" };
const KEY_PLACEHOLDER: Record<AgentAccountAgent, string> = { claude: "sk-ant-…", codex: "sk-proj-…" };

export const CONSOLE_NOTE = "A Claude Console sign-in without an API key cannot be a second account: Claude Code keeps it outside the account's folder. Make a key in the Console and add it as an API key instead.";
export const MCP_NOTE = "Every account gets your MCP servers, but not their OAuth sign-ins: sign in to such a server again in a tab on that account.";

/** Add account (#980): the agent's own sign-in into a new folder, or another API key. */
export function AgentAccountAdd({ harness, agentName, onAdded, onClose }: {
  harness: AgentAccountAgent;
  agentName: string;
  /** A new account is listed; `view` is the list it came back with, when the command returned one. */
  onAdded: (account: AgentAccount | null, view: AgentAccounts | null) => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<"subscription" | "apiKey">("subscription");
  const [message, setMessage] = useState<{ tone: "ok" | "problem"; text: string } | null>(null);
  const signIn = useAccountSignIn();
  const subscription = SUBSCRIPTION[harness];

  const start = async () => {
    setMessage(null);
    try {
      const end = await signIn.begin(() => agentAccounts.addStart(harness));
      if (end.status === "added") { onAdded(end.account, null); return; }
      setMessage(signInMessage(end, agentName));
    } catch (e) {
      setMessage({ tone: "problem", text: errorMessage(e) });
    }
  };

  return <div role="region" aria-label={`Add a ${agentName} account`} className="mt-3 border-t border-hairline pt-3">
    <Segmented aria-label="Kind of account" value={kind} disabled={signIn.busy} onChange={(next) => { setKind(next); setMessage(null); }}
      options={[{ value: "subscription", label: subscription.title }, { value: "apiKey", label: "API key" }]} />
    {kind === "subscription" ? <div className="mt-3">
      <p className="max-w-[60ch] text-support text-muted-foreground">{subscription.how}</p>
      {signIn.busy
        ? <SignInProgress started={signIn.started} agentName={agentName} onCancel={signIn.cancel} />
        : <div className="mt-3 flex gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => void start()}>Sign in</Button>
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
        </div>}
      {harness === "claude" && <p className="mt-3 max-w-[60ch] text-support text-faint">{CONSOLE_NOTE}</p>}
    </div> : <KeyForm harness={harness} agentName={agentName} onAdded={(view) => onAdded(null, view)} onClose={onClose} />}
    {message && <p role={message.tone === "problem" ? "alert" : "status"} className={cn("mt-2 text-body", message.tone === "problem" ? "text-destructive" : "text-add")}>{message.text}</p>}
    {harness === "claude" && <p className="mt-2 text-support text-faint">{MCP_NOTE}</p>}
  </div>;
}

/** Another API key, its own Keychain item: the key goes to the app once and never comes back. */
function KeyForm({ harness, agentName, onAdded, onClose }: { harness: AgentAccountAgent; agentName: string; onAdded: (view: AgentAccounts) => void; onClose: () => void }) {
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [shown, setShown] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!key.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const view = await agentAccounts.addKey(harness, key, label.trim() || null);
      setKey("");
      onAdded(view);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return <div className="mt-3 grid max-w-md gap-2">
    <div className="tx-field flex h-9 min-w-0 items-center gap-1 rounded-[11px] ps-3 pe-1.5">
      <input aria-label={KEY_LABEL[harness]} type={shown ? "text" : "password"} value={key} autoComplete="off" spellCheck={false} placeholder={KEY_PLACEHOLDER[harness]}
        onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
        className="min-w-0 flex-1 bg-transparent font-mono text-code outline-none placeholder:text-faint" />
      <WithTooltip label={shown ? "Hide the key" : "Show the key"}>
        <Button variant="ghost" size="icon-xs" aria-label={shown ? "Hide the key" : "Show the key"} onClick={() => setShown(!shown)}>{shown ? <EyeOff /> : <Eye />}</Button>
      </WithTooltip>
    </div>
    <TextField aria-label="Label (optional)" value={label} maxLength={60} placeholder="Label, such as Work key" onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />
    <p className="text-support text-muted-foreground">Kept in {secretStoreShort} as an account of its own. {agentName} gets it only in tabs started on this account.</p>
    {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    <div className="mt-1 flex gap-1.5">
      <Button size="sm" variant="secondary" disabled={saving || !key.trim()} onClick={() => void save()}>
        {saving ? <ProcessingMark size="icon" tone="current" decorative /> : null} Add key
      </Button>
      <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
    </div>
  </div>;
}
