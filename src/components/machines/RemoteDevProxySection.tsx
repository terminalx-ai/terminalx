import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Row, Rows, Section, StateWord, type Tone } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  listRemoteDevProxies,
  startRemoteDevProxy,
  stopRemoteDevProxy,
  type ProxyProtocol,
  type RemotePortMapping,
  type StartRemoteDevProxyInput,
} from "@/lib/remoteDevProxy";
import { useSessionSelector } from "@/lib/sessions";

/** How often the shown proxies' state is read again, so a badge never goes stale. */
export const PROXY_POLL_MS = 5000;
/** A proxy no session owns: it lives until it is stopped. */
const NO_SESSION = "desktop";

export interface RemoteProxyDraft {
  sessionId: string;
  remoteHost: string;
  remotePort: string;
  protocol: ProxyProtocol;
  localUpstreamPort: string;
  label: string;
}

const DEFAULT_DRAFT: RemoteProxyDraft = {
  sessionId: "desktop",
  remoteHost: "",
  remotePort: "5173",
  protocol: "http",
  localUpstreamPort: "",
  label: "",
};

const FIELD_CLASS = "tx-field mt-1.5 h-8 w-full rounded-[10px] bg-transparent px-3 text-body font-normal text-foreground outline-none placeholder:text-faint";

const CONTROL_OR_SPACE_RE = /\s|[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function parsePort(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

/** Verify that a proxy URL uses `http:` and targets a local loopback host only. */
export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/** Format the local loopback URL for an active or pending remote dev proxy mapping. */
export function localProxyUrl(mapping: RemotePortMapping): string {
  const scheme = mapping.protocol === "socks5" ? "socks5" : "http";
  const addr =
    mapping.state.kind === "active" && mapping.state.localAddr.trim()
      ? mapping.state.localAddr.trim()
      : `127.0.0.1:${mapping.localPort}`;
  return `${scheme}://${addr}`;
}

/** Validate user form input against the Rust `start_remote_dev_proxy` contract. */
export function validateRemoteProxyDraft(
  draft: RemoteProxyDraft,
): { ok: true; input: StartRemoteDevProxyInput } | { ok: false; error: string } {
  const sessionId = draft.sessionId.trim();
  if (!sessionId) {
    return { ok: false, error: "Session ID is required." };
  }
  if (CONTROL_OR_SPACE_RE.test(sessionId)) {
    return { ok: false, error: "Session ID must not contain spaces or control characters." };
  }

  const remoteHost = draft.remoteHost.trim();
  if (!remoteHost) {
    return { ok: false, error: "Remote host is required." };
  }
  if (CONTROL_OR_SPACE_RE.test(remoteHost)) {
    return { ok: false, error: "Remote host must not contain spaces or control characters." };
  }

  const remotePort = parsePort(draft.remotePort);
  if (remotePort === null) {
    return { ok: false, error: "Remote port must be a number between 1 and 65535." };
  }

  const upstreamTrimmed = draft.localUpstreamPort.trim();
  let localUpstreamPort: number | undefined;
  if (draft.protocol === "http") {
    const parsedUpstream = parsePort(upstreamTrimmed);
    if (parsedUpstream === null) {
      return {
        ok: false,
        error: "HTTP proxies require a local upstream port between 1 and 65535.",
      };
    }
    localUpstreamPort = parsedUpstream;
  } else if (upstreamTrimmed.length > 0) {
    const parsedUpstream = parsePort(upstreamTrimmed);
    if (parsedUpstream === null) {
      return {
        ok: false,
        error: "Local upstream port must be between 1 and 65535 when provided.",
      };
    }
    localUpstreamPort = parsedUpstream;
  }

  const label = draft.label.trim();
  const input: StartRemoteDevProxyInput = {
    sessionId,
    remoteHost,
    remotePort,
    protocol: draft.protocol,
    ...(localUpstreamPort !== undefined ? { localUpstreamPort } : {}),
    ...(label ? { label } : {}),
  };

  return { ok: true, input };
}

function stateWord(state: RemotePortMapping["state"]): { label: string; tone: Tone } {
  switch (state.kind) {
    case "active":
      return { label: "Active", tone: "done" };
    case "starting":
      return { label: "Starting", tone: "working" };
    case "unhealthy":
      return { label: "Not answering", tone: "failed" };
    case "closed":
      return { label: "Closed", tone: "neutral" };
  }
}

export function RemoteDevProxySection() {
  const [mappings, setMappings] = useState<RemotePortMapping[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<RemoteProxyDraft>(DEFAULT_DRAFT);
  const [formError, setFormError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const [stoppingIds, setStoppingIds] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async (quiet = false) => {
    const seq = ++refreshSeqRef.current;
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    try {
      const next = await listRemoteDevProxies();
      if (!mountedRef.current || refreshSeqRef.current !== seq) return;
      setMappings(Array.isArray(next) ? next : []);
    } catch (err) {
      if (!mountedRef.current || refreshSeqRef.current !== seq) return;
      setError(errorMessage(err));
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    const poll = setInterval(() => void refresh(true), PROXY_POLL_MS);
    return () => {
      mountedRef.current = false;
      clearInterval(poll);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, [refresh]);

  // The sessions a proxy can belong to: a deleted session closes its proxies.
  const sessionChoices = useSessionSelector((store) => store.sessions)
    .filter((session) => !session.archived)
    .map((session) => ({ id: session.id, title: session.title?.trim() || session.id }));

  const handleStart = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validation = validateRemoteProxyDraft(draft);
    if (!validation.ok) {
      setFormError(validation.error);
      return;
    }

    setStarting(true);
    setFormError(null);
    setError(null);
    try {
      const created = await startRemoteDevProxy(validation.input);
      if (!mountedRef.current) return;
      setMappings((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setDraft({ ...DEFAULT_DRAFT, protocol: draft.protocol, sessionId: draft.sessionId });
      setFormOpen(false);
    } catch (err) {
      if (mountedRef.current) setFormError(errorMessage(err));
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  };

  const handleStop = async (mapping: RemotePortMapping) => {
    setStoppingIds((prev) => {
      const next = new Set(prev);
      next.add(mapping.id);
      return next;
    });
    setError(null);
    try {
      await stopRemoteDevProxy(mapping.id);
      if (!mountedRef.current) return;
      setMappings((prev) => prev.filter((item) => item.id !== mapping.id));
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
    } finally {
      if (mountedRef.current) {
        setStoppingIds((prev) => {
          if (!prev.has(mapping.id)) return prev;
          const next = new Set(prev);
          next.delete(mapping.id);
          return next;
        });
      }
    }
  };

  const handleCopy = async (mapping: RemotePortMapping) => {
    const url = localProxyUrl(mapping);
    try {
      await copyText(url);
      if (!mountedRef.current) return;
      setCopiedId(mapping.id);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopiedId((current) => (current === mapping.id ? null : current));
        }
      }, 1800);
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
    }
  };

  const handleOpen = async (mapping: RemotePortMapping) => {
    const url = localProxyUrl(mapping);
    if (!isLoopbackHttpUrl(url)) {
      setError("Refused to open a non-loopback proxy URL.");
      return;
    }
    try {
      await openExternalWebUrl(url, { allowHttp: true });
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
    }
  };

  const http = draft.protocol === "http";
  return (
    <Section
      className="mt-8"
      data-testid="remote-dev-proxy-section"
      title="Dev server proxies"
      note={mappings.length > 0 || formOpen ? "An address on this computer for a server running on another one." : undefined}
      actions={!formOpen && <>
        <WithTooltip label="Refresh"><Button size="icon-sm" variant="ghost" aria-label="Refresh remote dev proxies" busy={loading && mappings.length > 0} onClick={() => void refresh()}><RefreshCw /></Button></WithTooltip>
        <Button size="sm" variant="secondary" onClick={() => { setFormOpen(true); setFormError(null); }}>New proxy</Button>
      </>}
    >
      {formOpen && (
        <form onSubmit={(event) => void handleStart(event)} data-testid="remote-dev-proxy-form" className="tx-unfold mb-4 grid gap-4 border-y border-hairline py-4">
          <div>
            <Segmented<ProxyProtocol>
              aria-label="Proxy protocol"
              value={draft.protocol}
              onChange={(protocol) => {
                setDraft((prev) => ({ ...prev, protocol }));
                setFormError(null);
              }}
              options={[
                { value: "http", label: "HTTP" },
                { value: "socks5", label: "SOCKS5" },
              ]}
            />
            <p className="mt-2 text-support text-muted-foreground" data-testid="remote-dev-proxy-mode-note">
              {http
                ? "Gives a local address to a tunnel that is already open, such as one from ssh -L. It opens no tunnel itself."
                : "A SOCKS5 proxy only this computer can reach. Give it a tunnel’s local port to send that traffic there."}
            </p>
          </div>
          <div className="grid gap-4 text-body font-medium text-foreground sm:grid-cols-2">
            <label>
              Remote host
              <input type="text" aria-label="Remote host" placeholder="dev-box" spellCheck={false} value={draft.remoteHost} onChange={(event) => setDraft((prev) => ({ ...prev, remoteHost: event.target.value }))} className={FIELD_CLASS} />
            </label>
            <label>
              Remote port
              <input type="text" inputMode="numeric" aria-label="Remote port" placeholder="5173" value={draft.remotePort} onChange={(event) => setDraft((prev) => ({ ...prev, remotePort: event.target.value }))} className={cn(FIELD_CLASS, "font-mono")} />
            </label>
            <label>
              The tunnel’s port on this computer{!http && <span className="font-normal text-faint"> (optional)</span>}
              <input type="text" inputMode="numeric" aria-label="Local upstream port" placeholder="15173" value={draft.localUpstreamPort} onChange={(event) => setDraft((prev) => ({ ...prev, localUpstreamPort: event.target.value }))} className={cn(FIELD_CLASS, "font-mono")} />
            </label>
            <label>
              Name<span className="font-normal text-faint"> (optional)</span>
              <input type="text" aria-label="Proxy label" placeholder="Vite dev server" value={draft.label} onChange={(event) => setDraft((prev) => ({ ...prev, label: event.target.value }))} className={FIELD_CLASS} />
            </label>
            <label className="sm:col-span-2">
              Stops with
              <select aria-label="Session" value={draft.sessionId} onChange={(event) => setDraft((prev) => ({ ...prev, sessionId: event.target.value }))} className={FIELD_CLASS}>
                <option value={NO_SESSION}>This computer (no session)</option>
                {sessionChoices.map((session) => <option key={session.id} value={session.id}>{session.title}</option>)}
              </select>
            </label>
          </div>
          {formError && <p role="alert" className="text-body text-destructive" data-testid="remote-dev-proxy-form-error">{formError}</p>}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={starting} onClick={() => { setFormOpen(false); setFormError(null); }}>Cancel</Button>
            <Button type="submit" size="sm" variant="secondary" busy={starting}>Start proxy</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-body text-destructive" data-testid="remote-dev-proxy-error">{error}</p>}
      {loading && mappings.length === 0 && !error && <p role="status" className="text-support text-muted-foreground" data-testid="remote-dev-proxy-loading">Looking for running proxies…</p>}
      {!loading && mappings.length === 0 && !error && !formOpen && <p className="text-support text-muted-foreground" data-testid="remote-dev-proxy-empty">None running. Start one to open a server on another computer as if it ran on this one.</p>}
      {mappings.length > 0 && (
        <Rows label="Remote dev proxies">
          {mappings.map((mapping) => {
            const url = localProxyUrl(mapping);
            const state = stateWord(mapping.state);
            const target = `${mapping.remoteHost}:${mapping.remotePort}`;
            const displayName = mapping.label?.trim() || target;
            const owner = sessionChoices.find((session) => session.id === mapping.sessionId)?.title;
            const canOpen = mapping.protocol === "http" && mapping.state.kind === "active";
            return (
              <Row
                key={mapping.id}
                data-testid="remote-dev-proxy-row"
                data-mapping-id={mapping.id}
                title={displayName}
                onOpen={canOpen ? () => void handleOpen(mapping) : undefined}
                openLabel={canOpen ? `Open ${displayName} in browser` : undefined}
                note={<span title={`Goes to ${target}${owner ? `, stops with ${owner}` : ""}`}><span className="font-mono">{url}</span> to {target}</span>}
                state={<StateWord tone={state.tone} live={state.tone === "working"}>{state.label}</StateWord>}
                keepActions
                actions={<>
                  <Button size="xs" variant="ghost" aria-label={`Copy proxy URL for ${displayName}`} onClick={() => void handleCopy(mapping)}>{copiedId === mapping.id ? "Copied" : "Copy"}</Button>
                  <Button size="xs" variant="ghost" busy={stoppingIds.has(mapping.id)} disabled={stoppingIds.has(mapping.id)} aria-label={`Stop proxy ${displayName}`} onClick={() => void handleStop(mapping)}>Stop</Button>
                </>}
              >
                {mapping.state.kind === "unhealthy" && <p className="text-body text-destructive">{mapping.state.reason}</p>}
              </Row>
            );
          })}
        </Rows>
      )}
    </Section>
  );
}
