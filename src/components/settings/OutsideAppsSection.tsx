import { useCallback, useEffect, useState } from "react";
import { Plug } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Notice, Row, Rows, StateWord } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { externalMcp, type AuthorizedClientView } from "@/lib/externalMcp";
import { setExternalMcpStatus, useExternalMcpStatus } from "@/lib/externalMcpStatus";
import { accessOfScopes, accessWords, baseOf, destinationName, lostItsAddress, openConnectDialog, outsideAppInfo, outsideApps, useConnectDialog, type LocalAppView, type OutsideAppId } from "@/lib/outsideApps";
import { RegisteredSetting } from "./settingsRegistry";

/** Which of the dialog's web apps a sign-in came from, for its logo and for connecting it again. */
function webAppOf(client: AuthorizedClientView): OutsideAppId {
  const place = client.goesTo && client.goesTo.kind !== "thisComputer" ? client.goesTo.name : "";
  if (/(^|\.)(chatgpt|openai)\.com$/.test(place)) return "chatgptWeb";
  if (/(^|\.)claude\.(ai|com)$/.test(place)) return "claudeWeb";
  if (/(^|\.)(grok\.com|x\.ai)$|^grokbot$/.test(place)) return "grokBot";
  return "other";
}

/** Settings → MCP servers: the apps that may use TerminalX, and the way to connect one more. */
export function OutsideAppsSection() {
  const status = useExternalMcpStatus();
  const { open } = useConnectDialog();
  const [apps, setApps] = useState<LocalAppView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const read = useCallback(async () => {
    try { setApps(await outsideApps.list()); } catch (e) { setError(errorMessage(e)); }
  }, []);
  // Read again when the dialog closes: what was connected there belongs in the list.
  useEffect(() => { if (!open) void read(); }, [open, read]);

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try { await work(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  };
  const base = status?.running ? baseOf(status.effectiveUrl) : null;
  const local = apps.filter((app) => app.connection === "connected" || app.connection === "outdated");
  const clients = status?.authorizedClients ?? [];
  return (
    <div className="flex flex-col gap-3" data-testid="outside-apps">
      <RegisteredSetting setting="mcp.connectApps" control={<Button variant="accent" onClick={() => openConnectDialog()}><Plug aria-hidden />Connect an app</Button>} />
      {error && <Notice tone="failed"><span className="break-words text-foreground">{error}</span></Notice>}
      {local.length + clients.length > 0 && (
        <Rows label="Apps that can use TerminalX">
          {local.map((view) => {
            const info = outsideAppInfo(view.app);
            return (
              <Row key={view.app} lead={<AgentMark id={info.mark} decorative />} title={info.name} note={`${accessWords(view.access)} · ${view.file}`}
                state={view.connection === "outdated" ? <StateWord tone="attention">Starts another TerminalX</StateWord> : <StateWord tone="done">Connected</StateWord>}
                keepActions={view.connection === "outdated"}
                actions={<>
                  <Button size="sm" variant="ghost" onClick={() => openConnectDialog(view.app)}>{view.connection === "outdated" ? "Connect again" : "Change"}</Button>
                  <Button size="sm" variant="ghost" busy={busy === view.app} aria-label={`Disconnect ${info.name}`} onClick={() => void run(view.app, async () => { await outsideApps.disconnect(view.app); await read(); })}>Disconnect</Button>
                </>} />
            );
          })}
          {clients.map((client) => {
            const app = webAppOf(client);
            const lost = lostItsAddress(client, base);
            const place = destinationName(client.goesTo);
            return (
              <Row key={client.clientId} lead={<AgentMark id={outsideAppInfo(app).mark} decorative />} title={client.clientName} note={[accessWords(accessOfScopes(client.scopes)), place].filter(Boolean).join(" · ")}
                state={lost ? <StateWord tone="attention">Its address is gone</StateWord> : <StateWord tone={status?.running ? "done" : "neutral"}>{status?.running ? "Connected" : "Off"}</StateWord>}
                keepActions={lost}
                actions={<>
                  {lost && <Button size="sm" variant="ghost" onClick={() => openConnectDialog(app)}>Connect again</Button>}
                  <Button size="sm" variant="ghost" busy={busy === client.clientId} aria-label={`Disconnect ${client.clientName}`} onClick={() => void run(client.clientId, async () => setExternalMcpStatus(await externalMcp.revokeClient(client.clientId)))}>Disconnect</Button>
                </>} />
            );
          })}
        </Rows>
      )}
    </div>
  );
}
