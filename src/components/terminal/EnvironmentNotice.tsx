import { useEffect, useState } from "react";
import { environment } from "@/lib/localEnvironment";

/** Metadata-only polling also sees edits from another desktop window. */
export function EnvironmentNotice({ id, active = true }: { id: string; active?: boolean }) {
  const [status, setStatus] = useState({ changed: false, unavailable: false });
  useEffect(() => {
    setStatus({ changed: false, unavailable: false });
    if (!active) return;
    let live = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try { const status = await environment.changed(id); if (live) setStatus(status); }
      catch { /* A disconnected runtime has its own notice. */ }
      finally { pending = false; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    window.addEventListener("local-environment-changed", refresh);
    window.addEventListener("focus", refresh);
    return () => { live = false; clearInterval(timer); window.removeEventListener("local-environment-changed", refresh); window.removeEventListener("focus", refresh); };
  }, [id, active]);
  return (status?.changed || status?.unavailable) && active ? <p role="status" className="shrink-0 border-b border-hairline px-3 py-2 text-xs text-muted-foreground">{status.unavailable ? "This tab started without your environment variables: they could not be read. Check them in Settings → Secrets and variables, then open this terminal again or restart the agent." : "Your environment variables changed. To use them here, open this terminal again or restart the agent."}</p> : null;
}
