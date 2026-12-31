import { useState, type ReactNode } from "react";
import { ExternalLink } from "@/icons";
import { Button } from "@/components/ui/button";
import { Fold } from "@/components/ui/Fold";
import { Facts, StateWord, type Tone } from "@/components/ui/page";
import type { GooglePluginAccount, PluginApiKeyAccount } from "@/lib/googlePluginAuth";
import { AUTH_LABELS, agentsLabel, type McpServerRow, type McpStatus } from "@/lib/mcpServers";
import type { CatalogItem, PluginApiKeySpec, PluginAuthConfig } from "@/lib/pluginCatalog";
import { openExternalLink } from "./PluginDoc";

/** One service a plugin signs in to: its name, how it stands, and what to do about it on the same line. */
function Service({ name, state, statusId, children, actions, below, ...props }: {
  name: string;
  state: { label: string; tone: Tone; live?: boolean };
  statusId?: string;
  children?: ReactNode;
  actions?: ReactNode;
  below?: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <div {...props} className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body font-medium text-foreground">
            {name}
            <span data-testid={statusId}><StateWord tone={state.tone} live={state.live}>{state.label}</StateWord></span>
          </p>
          {children && <div className="mt-0.5 text-support text-muted-foreground">{children}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
      </div>
      {below}
    </div>
  );
}

const Failure = ({ children }: { children: ReactNode }) => <p role="alert" className="mt-2 break-words text-body text-destructive">{children}</p>;

/** Sign-in through the browser, with every account that is connected. The tokens stay in this computer's key store. */
export function PluginAuthCard({ auth, pluginTitle, added, accounts, signingIn, authError, onAdd, onSignIn, onSetAccountLabel, onSignOutAccount }: {
  auth: PluginAuthConfig;
  pluginTitle: string;
  added: boolean;
  accounts: readonly GooglePluginAccount[];
  signingIn: boolean;
  authError: string | null;
  onAdd: () => void;
  onSignIn: () => void;
  onSetAccountLabel: (email: string, label: string) => void;
  onSignOutAccount: (email: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const signedIn = accounts.length > 0;
  const state = signingIn
    ? { label: "Waiting for the browser", tone: "working" as const, live: true }
    : signedIn
      ? added ? { label: "Connected", tone: "done" as const } : { label: "Signed in, plugin not added", tone: "neutral" as const }
      : { label: added ? "Needs sign-in" : "Not signed in", tone: added ? "attention" as const : "neutral" as const };
  return (
    <Service
      data-testid="plugin-auth-card"
      name={auth.providerLabel.charAt(0).toUpperCase() + auth.providerLabel.slice(1)}
      statusId="plugin-auth-status"
      state={state}
      actions={<>
        {!added && signedIn && <Button variant="secondary" size="sm" onClick={onAdd}>Add {pluginTitle}</Button>}
        <Button variant={added && !signedIn ? "accent" : "secondary"} size="sm" busy={signingIn} onClick={onSignIn}>{signedIn ? "Add account" : "Sign in"}</Button>
      </>}
      below={<>
        {authError && <Failure>{authError}</Failure>}
        {signedIn && (
          <ul className="mt-2 flex flex-col divide-y divide-hairline">
            {accounts.map((entry) => (
              <li key={entry.email} data-testid="plugin-account-row" className="flex min-h-10 flex-wrap items-center justify-between gap-2 py-1.5 text-body">
                <span className="min-w-0 truncate text-foreground">{entry.email}{entry.label && <span className="text-muted-foreground"> · {entry.label}</span>}</span>
                {editing === entry.email ? (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      onSetAccountLabel(entry.email, label);
                      setEditing(null);
                    }}
                  >
                    <input
                      aria-label={`Label for ${entry.email}`}
                      autoFocus
                      value={label}
                      onChange={(event) => setLabel(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); setEditing(null); } }}
                      placeholder="Work, personal"
                      className="tx-field h-7 w-36 rounded-[9px] bg-transparent px-2.5 text-body text-foreground outline-none placeholder:text-faint"
                    />
                    <Button type="submit" size="sm" variant="secondary">Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                  </form>
                ) : (
                  <span className="flex items-center gap-1">
                    <Button variant="ghost" size="xs" onClick={() => { setEditing(entry.email); setLabel(entry.label ?? ""); }}>{entry.label ? "Edit label" : "Add label"}</Button>
                    <Button variant="ghost" size="xs" onClick={() => onSignOutAccount(entry.email)}>Sign out</Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <Fold className="mt-2" label="What it may reach">
          <Facts
            className="py-2 text-body"
            facts={[
              { label: "Used for", value: auth.usedFor },
              { label: "Sent only to", value: auth.domains.join(", ") },
              auth.scopes.length > 0 && { label: "Permissions asked", value: <ul className="flex flex-col gap-0.5 font-mono">{auth.scopes.map((scope) => <li key={scope} className="break-all">{scope}</li>)}</ul> },
            ]}
          />
        </Fold>
      </>}
    />
  );
}

/** How the MCP server behind a plugin stands, in a word. */
export function mcpStanding(row: McpServerRow | null, status: McpStatus | "checking" | undefined, busy = false): { label: string; tone: Tone; live?: boolean; needsSignIn: boolean } {
  const checked = status !== undefined && status !== "checking" ? status : null;
  if (busy) return { label: "Connecting", tone: "working", live: true, needsSignIn: false };
  if (status === "checking") return { label: "Checking", tone: "working", live: true, needsSignIn: false };
  if (!row) return { label: "Not set up", tone: "neutral", needsSignIn: false };
  if (row.off) return { label: "Off", tone: "neutral", needsSignIn: false };
  if (checked ? checked.state === "connected" : row.auth === "none" || row.hasSecret) return { label: "Connected", tone: "done", needsSignIn: false };
  if (checked ? checked.state === "needsSignIn" : row.auth === "oauth" && !row.hasSecret) return { label: "Needs sign-in", tone: "attention", needsSignIn: true };
  return checked?.state === "unreachable" ? { label: "Does not answer", tone: "attention", needsSignIn: false } : { label: "Set up", tone: "neutral", needsSignIn: false };
}

export function PluginMcpCard({ item, mcpRow, mcpStatus, busy, error, onAdd, onSignIn, onSignOut, onCheck, onConfigureMcp }: {
  item: CatalogItem;
  mcpRow: McpServerRow | null;
  mcpStatus?: McpStatus | "checking";
  busy: boolean;
  error: string | null;
  onAdd: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onCheck: () => void;
  onConfigureMcp: () => void;
}) {
  const auth = mcpRow?.auth ?? item.mcp?.auth ?? "oauth";
  const target = mcpRow?.target ?? item.mcp?.target ?? "";
  const standing = mcpStanding(mcpRow, mcpStatus, busy);
  const silent = mcpStatus && mcpStatus !== "checking" && mcpStatus.state === "unreachable" ? mcpStatus.detail : null;
  return (
    <Service
      data-testid="plugin-mcp-card"
      name={mcpRow?.name ?? item.mcp?.name ?? item.name}
      statusId="plugin-mcp-status"
      state={standing}
      actions={mcpRow ? <>
        {mcpRow.auth === "oauth" && mcpRow.hasSecret && !standing.needsSignIn && <Button variant="ghost" size="sm" disabled={busy} onClick={onSignOut}>Sign out</Button>}
        {!mcpRow.off && <Button variant="ghost" size="sm" disabled={busy || mcpStatus === "checking"} onClick={onCheck}>Check</Button>}
        <Button variant="secondary" size="sm" disabled={busy} onClick={onConfigureMcp}>Edit</Button>
        {mcpRow.auth === "oauth" && !mcpRow.off && (standing.needsSignIn || !mcpRow.hasSecret) && <Button variant="accent" size="sm" busy={busy} onClick={onSignIn}>Sign in</Button>}
      </> : <>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onConfigureMcp}>Set up by hand</Button>
        <Button variant="secondary" size="sm" busy={busy} onClick={onAdd}>Connect</Button>
      </>}
      below={<>
        {silent && <p className="mt-1.5 text-body text-warning">{silent}</p>}
        {error && <Failure>{error}</Failure>}
      </>}
    >
      <p>MCP server for {mcpRow ? agentsLabel(mcpRow.agents) : "Claude Code, Codex"} · {AUTH_LABELS[auth]}</p>
      {target && <p className="truncate font-mono" title={target}>{target}</p>}
    </Service>
  );
}

/** A key a person gets from the service itself. Without one the plugin still works, only slower or with limits. */
export function PluginApiKeyCard({ spec, saved, busy, onSave, onRemove }: {
  spec: PluginApiKeySpec;
  saved: PluginApiKeyAccount | undefined;
  busy: boolean;
  onSave: (providerId: string, apiKey: string) => Promise<boolean>;
  onRemove: (providerId: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const submit = async () => {
    const key = draft.trim();
    if (key && !busy && await onSave(spec.providerId, key)) setDraft("");
  };
  return (
    <Service
      data-testid={`plugin-apikey-card-${spec.providerId}`}
      name={spec.label}
      state={saved ? { label: "Connected", tone: "done" } : { label: "No key", tone: "neutral" }}
      actions={saved ? <>
        <span className="font-mono text-code text-muted-foreground">{saved.maskedKey}</span>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => onRemove(spec.providerId)}>Remove key</Button>
      </> : (
        <form className="flex items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <input
            type="password"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Paste key"
            aria-label={`Paste ${spec.label} API key`}
            disabled={busy}
            className="tx-field h-7 w-40 rounded-[9px] bg-transparent px-2.5 text-body text-foreground outline-none placeholder:text-faint disabled:opacity-50"
          />
          <Button type="submit" variant="secondary" size="sm" busy={busy} disabled={!draft.trim()}>Save key</Button>
        </form>
      )}
    >
      <p>{spec.summary}{!saved && ` ${spec.instructions}`}</p>
      <p>Sent only to {spec.domains.join(", ")}. {!saved && <button type="button" onClick={() => openExternalLink(spec.getKeyUrl)} className="inline-flex items-center gap-1 text-link underline-offset-4 outline-none hover:underline focus-visible:underline">Get a key <ExternalLink aria-hidden className="size-3" /></button>}</p>
    </Service>
  );
}
