import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button } from "@/components/ui/button";
import { StateWord } from "@/components/ui/page";

/** The person can revoke access without finding the agent's conversation. */
export function SelfUiAccess() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [grants, setGrants] = useState<{ id: string; expiresAt: number }[]>([]);
  useEffect(() => {
    let active = true;
    const refresh = () => void invoke<typeof grants>("self_ui_grants").then((grants) => { if (active && Array.isArray(grants)) setGrants(grants); }).catch(() => {});
    const stop = listen("self-ui-grants-changed", refresh).catch(() => () => {});
    refresh();
    return () => { active = false; void stop.then((stop) => stop()).catch(() => {}); };
  }, []);
  useEffect(() => {
    if (!grants.length) return;
    const timer = setTimeout(() => setGrants((current) => current.filter((grant) => grant.expiresAt > Date.now())), Math.max(0, Math.min(...grants.map((grant) => grant.expiresAt)) - Date.now()));
    return () => clearTimeout(timer);
  }, [grants]);
  if (!grants.length) return null;
  const until = new Date(Math.max(...grants.map((grant) => grant.expiresAt))).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const stop = async () => {
    setError(false);
    setBusy(true);
    try { await Promise.all(grants.map(({ id }) => invoke("self_ui_revoke", { id }))); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  return <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline px-4 py-1.5 text-body">
    <StateWord tone="attention" live>An agent can use this app</StateWord>
    <span className="min-w-0 flex-1 basis-48 text-muted-foreground">{error ? `That didn’t work, and it can still use the app. Try again; it ends by itself at ${until}.` : `Only the controls you allowed, until ${until}.`}</span>
    <Button size="xs" variant="secondary" busy={busy} onClick={() => void stop()}>Stop access</Button>
  </div>;
}
