import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  Plus,
  RefreshCw,
  Square,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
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
import { soft } from "./machineText";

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

const FIELD_CLASS =
  "h-8 w-full rounded-control border border-hairline bg-background px-2.5 text-xs text-foreground placeholder:text-placeholder outline-none transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20";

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

function stateBadge(state: RemotePortMapping["state"]): { label: string; className: string } {
  switch (state.kind) {
    case "active":
      return { label: "Active", className: "tx-status-pill tx-pill-success" };
    case "starting":
      return { label: "Starting", className: "tx-status-pill tx-pill-working" };
    case "unhealthy":
      return { label: "Unhealthy", className: "tx-status-pill tx-pill-error" };
    case "closed":
      return { label: "Closed", className: "tx-status-pill tx-pill-neutral" };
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

  return (
    <section
      className="mt-6"
      aria-labelledby="remote-dev-proxy-heading"
      data-testid="remote-dev-proxy-section"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 id="remote-dev-proxy-heading" className="text-sm font-semibold text-foreground">
            Remote Dev Proxies
          </h3>
          <p className={cn(soft, "mt-0.5")}>
            Local loopback HTTP and SOCKS5 listeners bound to{" "}
            <span className="font-mono text-xs">127.0.0.1</span> for forwarding existing local
            tunnel upstreams (does not open SSH tunnels automatically).
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            aria-expanded={formOpen}
            onClick={() => {
              setFormOpen((open) => !open);
              setFormError(null);
            }}
          >
            {formOpen ? <X /> : <Plus />} {formOpen ? "Close" : "New proxy"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0"
            aria-label="Refresh remote dev proxies"
            disabled={loading}
            onClick={() => void refresh()}
          >
            {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh
          </Button>
        </div>
      </div>

      {formOpen && (
        <form
          onSubmit={(event) => void handleStart(event)}
          data-testid="remote-dev-proxy-form"
          className="mt-3 rounded-xl border border-hairline bg-veil-card/40 p-3.5 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Start loopback proxy</span>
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
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground" data-testid="remote-dev-proxy-mode-note">
            {draft.protocol === "http"
              ? "Forwards an ephemeral 127.0.0.1 HTTP port to an already-running local upstream port on 127.0.0.1 (for example, an SSH -L tunnel). Remote host and port are saved as metadata."
              : "Starts a loopback-only SOCKS5 proxy on 127.0.0.1 restricted to localhost/127.0.0.1 targets. Provide a local upstream port to route the target port to a local tunnel."}
          </p>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                Remote host
              </span>
              <input
                type="text"
                aria-label="Remote host"
                placeholder="dev-box"
                spellCheck={false}
                value={draft.remoteHost}
                onChange={(event) => setDraft((prev) => ({ ...prev, remoteHost: event.target.value }))}
                className={FIELD_CLASS}
              />
            </label>

            <label className="space-y-1">
              <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                Remote port
              </span>
              <input
                type="text"
                inputMode="numeric"
                aria-label="Remote port"
                placeholder="5173"
                value={draft.remotePort}
                onChange={(event) => setDraft((prev) => ({ ...prev, remotePort: event.target.value }))}
                className={cn(FIELD_CLASS, "font-mono")}
              />
            </label>

            <label className="space-y-1">
              <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                {draft.protocol === "http"
                  ? "Local upstream port (required for HTTP)"
                  : "Local upstream port (optional)"}
              </span>
              <input
                type="text"
                inputMode="numeric"
                aria-label="Local upstream port"
                placeholder={
                  draft.protocol === "http"
                    ? "15173"
                    : "Optional: route target port to 127.0.0.1 port"
                }
                value={draft.localUpstreamPort}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, localUpstreamPort: event.target.value }))
                }
                className={cn(FIELD_CLASS, "font-mono")}
              />
            </label>

            <label className="space-y-1">
              <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                Label (optional)
              </span>
              <input
                type="text"
                aria-label="Proxy label"
                placeholder="Vite dev server"
                value={draft.label}
                onChange={(event) => setDraft((prev) => ({ ...prev, label: event.target.value }))}
                className={FIELD_CLASS}
              />
            </label>

            <label className="space-y-1 sm:col-span-2">
              <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                Session
              </span>
              <select
                aria-label="Session"
                value={draft.sessionId}
                onChange={(event) => setDraft((prev) => ({ ...prev, sessionId: event.target.value }))}
                className={FIELD_CLASS}
              >
                <option value={NO_SESSION}>This computer (no session)</option>
                {sessionChoices.map((session) => (
                  <option key={session.id} value={session.id}>
                    {session.title}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {formError && (
            <p role="alert" className="text-xs text-destructive" data-testid="remote-dev-proxy-form-error">
              {formError}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={starting}
              onClick={() => {
                setFormOpen(false);
                setFormError(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" variant="secondary" disabled={starting}>
              {starting ? <ProcessingMark size="icon" tone="current" decorative /> : null}
              {starting ? "Starting…" : "Start proxy"}
            </Button>
          </div>
        </form>
      )}

      {error && (
        <p role="alert" className="mt-2.5 text-xs text-destructive" data-testid="remote-dev-proxy-error">
          {error}
        </p>
      )}

      {loading && mappings.length === 0 && !error && (
        <p className="mt-2.5 text-xs text-faint" data-testid="remote-dev-proxy-loading">
          Checking active remote dev proxies…
        </p>
      )}

      {!loading && mappings.length === 0 && !error && (
        <p className="mt-2.5 text-xs text-faint" data-testid="remote-dev-proxy-empty">
          No loopback dev proxies running. Start one to forward a local tunnel upstream on 127.0.0.1.
        </p>
      )}

      {mappings.length > 0 && (
        <ul className="mt-2.5 grid grid-cols-1 gap-2" aria-label="Remote dev proxies">
          {mappings.map((mapping) => {
            const url = localProxyUrl(mapping);
            const badge = stateBadge(mapping.state);
            const displayName = mapping.label?.trim() || `${mapping.remoteHost}:${mapping.remotePort}`;
            const detailLine = `${url} · target ${mapping.remoteHost}:${mapping.remotePort} · session ${mapping.sessionId}`;
            const isStopping = stoppingIds.has(mapping.id);
            const isCopied = copiedId === mapping.id;
            const canOpenInBrowser = mapping.protocol === "http" && mapping.state.kind === "active";

            return (
              <li
                key={mapping.id}
                data-testid="remote-dev-proxy-row"
                data-mapping-id={mapping.id}
                className="rounded-xl border border-hairline bg-veil-card/40 px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted">
                    <Globe className="size-[15px] text-muted-foreground" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground" title={displayName}>
                        {displayName}
                      </span>
                      <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-2xs uppercase text-muted-foreground">
                        {mapping.protocol}
                      </span>
                      <span className={badge.className}>{badge.label}</span>
                    </div>
                    <div
                      className="mt-0.5 truncate font-mono text-xs text-faint"
                      title={detailLine}
                    >
                      {url} · target {mapping.remoteHost}:{mapping.remotePort}
                      <span className="text-muted-foreground"> · session {mapping.sessionId}</span>
                    </div>
                    {mapping.state.kind === "unhealthy" && (
                      <p className="mt-1 text-xs text-destructive">{mapping.state.reason}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Copy proxy URL for ${displayName}`}
                      onClick={() => void handleCopy(mapping)}
                    >
                      {isCopied ? <Check className="text-add" /> : <Copy />}
                      {isCopied ? "Copied" : "Copy URL"}
                    </Button>
                    {canOpenInBrowser && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Open ${displayName} in browser`}
                        onClick={() => void handleOpen(mapping)}
                      >
                        <ExternalLink /> Open
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="hover:text-destructive"
                      disabled={isStopping}
                      aria-label={`Stop proxy ${displayName}`}
                      onClick={() => void handleStop(mapping)}
                    >
                      {isStopping ? <ProcessingMark size="icon" tone="current" decorative /> : <Square />} Stop
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
