import { useState } from "react";
import { LogoJira } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/controls";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { errorMessage, issues as issuesApi, type JiraStatus } from "@/lib/api";

const JIRA_TOKENS_URL = "https://id.atlassian.com/manage-profile/security/api-tokens";

/**
 * Why `site` is not a Jira site TerminalX keeps, or `null` when it is one:
 * HTTPS, and only the site, as the app checks it again.
 */
export function jiraSiteProblem(site: string): string | null {
  const typed = site.trim();
  if (!typed) return "Enter your Jira site.";
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    return "Enter the site as https://your-domain.atlassian.net.";
  }
  if (url.protocol !== "https:") return "The Jira site must start with https://.";
  if (url.username || url.password) return "The Jira site cannot carry a user name or password.";
  if (!url.hostname) return "The Jira site needs a host name.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[0-9.]+$/.test(host)) return "The Jira site must be a host name, not an IP address.";
  if (host === "localhost" || /\.(localhost|local|internal)$/.test(host)) return "The Jira site must be a public site, not a local or internal address.";
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash || typed.endsWith("?") || typed.endsWith("#")) return "Enter only the site, without a path.";
  return null;
}

/** What the form would send, or why it can't yet. */
export function jiraFormProblem(site: string, email: string, token: string): string | null {
  return jiraSiteProblem(site) ?? (!email.trim().includes("@") ? "Enter the e-mail address of your Atlassian account." : !token.trim() ? "Enter an API token." : null);
}

/**
 * The site, e-mail and API token Jira is read with. Kept only once Jira
 * accepts them; the token is never shown again.
 */
export function JiraConnectForm({ onConnected, autoFocus = false }: { onConnected: (status: JiraStatus) => void; autoFocus?: boolean }) {
  const [site, setSite] = useState("");
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const problem = jiraFormProblem(site, email, token);

  const connect = async () => {
    setTried(true);
    if (problem || saving) return;
    setSaving(true);
    setError(null);
    try {
      const status = await issuesApi.jiraSetCredentials(site.trim(), email.trim(), token.trim());
      setToken("");
      if (status.connected) onConnected(status);
      else setError("Jira did not accept these details.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const shown = error ?? (tried ? problem : null);
  return (
    <form
      className="flex w-full max-w-sm flex-col gap-2 text-left"
      data-testid="jira-connect-form"
      onSubmit={(e) => {
        e.preventDefault();
        void connect();
      }}
    >
      <TextField autoFocus={autoFocus} aria-label="Jira site" value={site} onChange={(e) => setSite(e.target.value)} placeholder="https://your-domain.atlassian.net" spellCheck={false} />
      <TextField type="email" aria-label="Jira e-mail" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" spellCheck={false} />
      <TextField type="password" aria-label="Jira API token" value={token} onChange={(e) => setToken(e.target.value)} placeholder="API token" spellCheck={false} className="font-mono" />
      <div className="flex items-center justify-between gap-2">
        <button type="button" className="rounded text-body text-muted-foreground underline decoration-hairline-strong underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45" onClick={() => void openExternalWebUrl(JIRA_TOKENS_URL).catch(() => {})}>
          Create a token in Atlassian
        </button>
        <Button size="sm" type="submit" disabled={saving || (tried && !!problem)}>
          {saving && <ProcessingMark size="icon" tone="current" decorative />}
          Connect
        </Button>
      </div>
      {shown && (
        <p role="alert" className="text-body text-destructive">
          {shown}
        </p>
      )}
    </form>
  );
}

/** Jira is on but not connected: the Issues page asks for the site, e-mail and token. */
export function ConnectJira({ onConnected }: { onConnected: (status: JiraStatus) => void }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center" data-testid="connect-jira">
      <LogoJira className="size-7 text-foreground" aria-hidden />
      <p className="text-base font-medium text-foreground">Connect Jira</p>
      <p className="max-w-[40ch] text-body text-muted-foreground">See, edit and create your Jira Cloud issues, and start sessions from them.</p>
      <div className="mt-3 flex w-full justify-center"><JiraConnectForm onConnected={onConnected} autoFocus /></div>
    </div>
  );
}
