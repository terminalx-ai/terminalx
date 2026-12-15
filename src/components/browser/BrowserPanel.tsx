import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Globe, KeyRound, Plus, RefreshCw, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import * as apiModule from "@/lib/api";
import { errorMessage, type BrowserPage } from "@/lib/api";
import { bootBrowser, closeBrowserPage, focusBrowserPage, openBrowserPage, pagesFor, refreshBrowserPages, useBrowserSelector } from "@/lib/browser";
import { cn } from "@/lib/cn";
import { showError } from "@/lib/errorToasts";
import { isArtifactPreviewUrl, listRemoteDevProxies } from "@/lib/remoteDevProxy";
import { BrowserImportDialog } from "./BrowserImportDialog";
import { BrowserView } from "./BrowserView";

interface LocalPortSuggestion {
  port: number;
  url: string;
  label: string;
  live: boolean;
}

const COMMON_DEV_PORTS: readonly { port: number; label: string }[] = [
  { port: 5173, label: "Vite" },
  { port: 3000, label: "Next / Dev" },
  { port: 4173, label: "Preview" },
  { port: 8080, label: "HTTP" },
  { port: 8000, label: "API" },
  { port: 4321, label: "Astro" },
  { port: 4200, label: "Angular" },
  { port: 3001, label: "Dev" },
  { port: 5174, label: "Vite" },
  { port: 8888, label: "Notebook" },
];

const QUICK_FALLBACK_PORTS: readonly { port: number; label: string }[] = [
  { port: 5173, label: "Vite" },
  { port: 3000, label: "Dev" },
  { port: 8080, label: "HTTP" },
];

/** Extract the port number from a loopback URL (`localhost` / `127.0.0.1` / `[::1]`). */
export function extractLocalhostPort(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") return null;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/**
 * The side panel's browser: the workspace's pages beside the chat. It is the
 * same Chromium the agent drives, so a page the agent opened is here to
 * watch and use, and a page opened here is one the agent can read and act
 * in. Picking a page makes it the workspace's active one, the page the
 * agent's browser commands act on. Pages show as small tabs over the page;
 * with none, an address to open.
 */
export function BrowserPanel({
  sessionId,
  cwd,
  active,
  pendingArtifactUrl,
}: {
  sessionId: string;
  cwd: string;
  active: boolean;
  /** Programmatic request (e.g. from RightPanelNewTabHub) to open an `artifact://` URL directly in preview. */
  pendingArtifactUrl?: { url: string; seq: number } | null;
}) {
  const storePages = useBrowserSelector((s) => s.pages);
  const focusedPanelPageId = useBrowserSelector((s) => s.focusedPanelPageId);
  const focusedPanelSeq = useBrowserSelector((s) => s.focusedPanelSeq);
  const [artifactPages, setArtifactPages] = useState<BrowserPage[]>([]);
  const artifactPagesRef = useRef(artifactPages);
  artifactPagesRef.current = artifactPages;
  const pages = useMemo(() => [...pagesFor(storePages, cwd), ...artifactPages], [storePages, cwd, artifactPages]);
  const [picked, setPicked] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const tabListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void bootBrowser();
  }, []);

  // Each request to show a page applies once, as soon as the page is listed;
  // the reader's later picks then stand until the next request.
  const appliedFocusSeq = useRef(0);
  useEffect(() => {
    if (!focusedPanelPageId || focusedPanelSeq === appliedFocusSeq.current) return;
    if (pages.some((p) => p.id === focusedPanelPageId || p.browserPageId === focusedPanelPageId)) {
      appliedFocusSeq.current = focusedPanelSeq;
      setPicked(focusedPanelPageId);
      setAdding(false);
    }
  }, [focusedPanelPageId, focusedPanelSeq, pages]);

  useEffect(() => {
    if (!pendingArtifactUrl || !isArtifactPreviewUrl(pendingArtifactUrl.url)) return;
    const url = pendingArtifactUrl.url;
    const existing = artifactPagesRef.current.find((p) => p.url === url);
    if (existing) {
      setPicked(existing.id);
      setAdding(false);
      return;
    }
    const id = `artifact:${pendingArtifactUrl.seq}`;
    const entry: BrowserPage = {
      id,
      browserPageId: id,
      profileId: "artifact",
      tabId: id,
      url,
      title: hostOf(url) || "Artifact preview",
      workspacePath: cwd,
      created: new Date().toISOString(),
      active: true,
      index: artifactPagesRef.current.length,
    };
    setArtifactPages((prev) => (prev.some((p) => p.url === url) ? prev : [...prev, entry]));
    setPicked(id);
    setAdding(false);
  }, [pendingArtifactUrl, cwd]);

  const onTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tabs = [...(tabListRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    if (tabs.length === 0) return;
    const currentTab = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
    const at = currentTab ? tabs.indexOf(currentTab) : -1;
    if (at < 0) return;
    const nextIdx =
      event.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : null;
    if (nextIdx === null) return;
    event.preventDefault();
    tabs[nextIdx]?.focus();
    tabs[nextIdx]?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  };

  // The page picked here, else the one the browser has in front, else the newest.
  const page = pages.find((p) => p.id === picked || p.browserPageId === picked) ?? pages.find((p) => p.active) ?? pages.at(-1);
  const showStart = adding || !page;

  const opened = (id: string) => {
    setPicked(id);
    setAdding(false);
    if (artifactPages.some((p) => p.id === id)) return;
    // The agent's "current page" follows the reader's pick, so both mean the same page.
    void focusBrowserPage(id).catch((e) => {
      const msg = errorMessage(e);
      if (msg.includes("browser_tab_not_found") || msg.toLowerCase().includes("no longer open")) {
        setPicked(null);
        void refreshBrowserPages().catch(() => undefined);
        return;
      }
      showError("Switch browser page", e);
    });
  };

  const openArtifact = (url: string) => {
    const id = `artifact:${Date.now()}`;
    const entry: BrowserPage = {
      id,
      browserPageId: id,
      profileId: "artifact",
      tabId: id,
      url,
      title: hostOf(url) || "Artifact preview",
      workspacePath: cwd,
      created: new Date().toISOString(),
      active: true,
      index: pages.length,
    };
    setArtifactPages((prev) => [...prev, entry]);
    setPicked(id);
    setAdding(false);
  };

  const closePage = (p: BrowserPage) => {
    if (artifactPages.some((a) => a.id === p.id)) {
      setArtifactPages((prev) => prev.filter((a) => a.id !== p.id));
      if (picked === p.id) setPicked(null);
      return;
    }
    void closeBrowserPage(sessionId, p.id).catch((e) => showError("Close browser page", e));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-card" data-testid="panel-browser">
      {pages.length > 0 && (
        <div
          ref={tabListRef}
          role="tablist"
          aria-label="Pages"
          aria-orientation="horizontal"
          onKeyDown={onTabListKeyDown}
          className="scrollbar-none flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-hairline bg-card px-2.5"
        >
          {pages.map((p, idx) => {
            const selected = !showStart && p.id === page?.id;
            const tabStop = selected || (showStart && idx === 0);
            return (
              <div
                key={p.id}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    closePage(p);
                  }
                }}
                className={cn(
                  "group relative flex h-7 max-w-[12rem] shrink-0 items-center gap-1 rounded-full pl-2.5 pr-1 text-xs font-medium transition-colors",
                  selected
                    ? "bg-selected text-foreground shadow-hairline"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={tabStop ? 0 : -1}
                  className="min-w-0 truncate rounded px-0.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                  title={p.url}
                  onClick={() => opened(p.id)}
                >
                  {p.title || hostOf(p.url) || "New page"}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${p.title || p.url}`}
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                    selected ? "opacity-80 hover:opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                  )}
                  onClick={() => closePage(p)}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
          <WithTooltip label="New page">
            <Button variant="ghost" size="icon-xs" aria-label="New page" className="shrink-0 self-center text-muted-foreground focus-visible:ring-inset" onClick={() => setAdding(true)}>
              <Plus />
            </Button>
          </WithTooltip>
          <WithTooltip label="Import browser logins">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Import browser logins"
              data-testid="browser-panel-import-btn"
              className="ml-auto shrink-0 self-center text-muted-foreground focus-visible:ring-inset"
              onClick={() => setImportOpen(true)}
            >
              <KeyRound className="size-3.5" />
            </Button>
          </WithTooltip>
        </div>
      )}
      <div className="min-h-0 flex-1">
        {showStart ? (
          <StartPage
            sessionId={sessionId}
            cwd={cwd}
            active={active}
            allPages={storePages}
            onOpened={opened}
            onOpenArtifact={openArtifact}
            onOpenImport={() => setImportOpen(true)}
            onCancel={pages.length ? () => setAdding(false) : undefined}
          />
        ) : (
          page && (
            <BrowserView
              key={page.id}
              session={{ id: sessionId }}
              page={page}
              active={active}
              compact
              onOpenImport={() => setImportOpen(true)}
            />
          )
        )}
      </div>
      <BrowserImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        defaultTargetProfile={page?.profileId && page.profileId !== "artifact" ? page.profileId : "default"}
      />
    </div>
  );
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === "about:" ? "" : u.host || url;
  } catch {
    return url;
  }
}

/** No page yet (or a new one): an address, live localhost dev-server chips, and what this browser is. */
function StartPage({
  sessionId,
  cwd,
  active,
  allPages,
  onOpened,
  onOpenArtifact,
  onOpenImport,
  onCancel,
}: {
  sessionId: string;
  cwd: string;
  active: boolean;
  allPages: readonly BrowserPage[];
  onOpened: (id: string) => void;
  onOpenArtifact?: (url: string) => void;
  onOpenImport: () => void;
  onCancel?: () => void;
}) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanTick, setScanTick] = useState(0);
  const [detectedPorts, setDetectedPorts] = useState<Record<number, LocalPortSuggestion>>({});

  useEffect(() => {
    if (!active) return;
    let live = true;
    const addPort = (suggestion: LocalPortSuggestion) => {
      if (!live) return;
      setDetectedPorts((prev) => {
        const existing = prev[suggestion.port];
        if (existing && existing.url === suggestion.url && existing.label === suggestion.label) return prev;
        return { ...prev, [suggestion.port]: suggestion };
      });
    };

    let checkLocalPort: ((port: number) => Promise<boolean>) | null = null;
    try {
      const candidate = apiModule.api?.portForwardingCheckLocalPort;
      if (typeof candidate === "function") checkLocalPort = candidate;
    } catch {
      checkLocalPort = null;
    }
    if (checkLocalPort) {
      for (const candidate of COMMON_DEV_PORTS) {
        void checkLocalPort(candidate.port)
          .then((inUse) => {
            if (inUse) {
              addPort({
                port: candidate.port,
                url: `http://localhost:${candidate.port}`,
                label: candidate.label,
                live: true,
              });
            }
          })
          .catch(() => undefined);
      }
    }

    if (typeof listRemoteDevProxies === "function") {
      void listRemoteDevProxies(sessionId)
        .then((mappings) => {
          if (!live || !Array.isArray(mappings)) return;
          for (const mapping of mappings) {
            if (mapping.state?.kind !== "active" && mapping.state?.kind !== "starting") continue;
            if (!mapping.localPort) continue;
            addPort({
              port: mapping.localPort,
              url: `http://127.0.0.1:${mapping.localPort}`,
              label: mapping.label || `Forwarded :${mapping.remotePort}`,
              live: true,
            });
          }
        })
        .catch(() => undefined);
    }

    return () => {
      live = false;
    };
  }, [active, sessionId, scanTick]);

  const liveSuggestions = useMemo<LocalPortSuggestion[]>(() => {
    const merged = new Map<number, LocalPortSuggestion>();
    for (const item of Object.values(detectedPorts)) {
      merged.set(item.port, item);
    }
    for (const p of allPages) {
      const port = extractLocalhostPort(p.url);
      if (port && !merged.has(port)) {
        const preset = COMMON_DEV_PORTS.find((c) => c.port === port);
        merged.set(port, {
          port,
          url: `http://localhost:${port}`,
          label: preset?.label ?? "Local",
          live: true,
        });
      }
    }
    return [...merged.values()].sort((a, b) => a.port - b.port);
  }, [detectedPorts, allPages]);

  const openAddress = useCallback(
    async (rawTarget: string) => {
      const target = rawTarget.trim();
      if (!target || busy) return;
      if (isArtifactPreviewUrl(target) && onOpenArtifact) {
        onOpenArtifact(target);
        return;
      }
      setBusy(true);
      setError(null);
      try {
        onOpened(await openBrowserPage(cwd, target));
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [busy, cwd, onOpenArtifact, onOpened],
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void openAddress(url);
  };

  const hasLivePorts = liveSuggestions.length > 0;
  const displayedPorts: readonly LocalPortSuggestion[] = hasLivePorts
    ? liveSuggestions
    : QUICK_FALLBACK_PORTS.map((item) => ({
        port: item.port,
        url: `http://localhost:${item.port}`,
        label: item.label,
        live: false,
      }));

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 overflow-y-auto bg-card px-6 py-6 text-center scrollbar-thin">
      <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-surface-subtle text-muted-foreground shadow-hairline">
        <Globe className="size-5" aria-hidden />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">Open a page beside the chat</p>
        <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">The agent uses this browser too: you can watch it work, and it can see and act in what you open.</p>
      </div>
      <form onSubmit={submit} className="flex w-full max-w-sm items-center gap-1.5 rounded-full bg-well py-1 pr-1.5 pl-3.5 shadow-hairline focus-within:ring-2 focus-within:ring-ring/40">
        <input
          autoFocus
          aria-label="Address"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && onCancel?.()}
          spellCheck={false}
          placeholder="localhost:5173 or a URL"
          className="h-7 min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-faint"
        />
        <Button type="submit" size="xs" disabled={!url.trim() || busy}>
          {busy ? "Opening…" : "Open"}
        </Button>
      </form>
      <div
        className="w-full max-w-sm space-y-2"
        data-testid={hasLivePorts ? "browser-live-ports" : "browser-quick-ports"}
      >
        <div className="flex items-center justify-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <span>{hasLivePorts ? "Active localhost servers" : "Quick open localhost"}</span>
          <button
            type="button"
            aria-label="Scan local ports"
            title="Rescan local dev server ports"
            data-testid="browser-rescan-ports"
            onClick={() => {
              setDetectedPorts({});
              setScanTick((n) => n + 1);
            }}
            className="grid size-5 place-items-center rounded-full text-faint outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            <RefreshCw aria-hidden className="size-3" />
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {displayedPorts.map((item) => (
            <button
              key={item.port}
              type="button"
              disabled={busy}
              data-testid={`browser-port-chip-${item.port}`}
              data-live={item.live ? "true" : "false"}
              onClick={() => void openAddress(item.url)}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-hairline bg-well px-2.5 text-xs text-foreground outline-none transition-colors hover:border-hairline-strong hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {item.live && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-add" />}
              <span className="font-mono text-xs tabular-nums">localhost:{item.port}</span>
              <span className="text-2xs text-faint">{item.label}</span>
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p role="alert" className="max-w-sm text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="browser-start-import-btn"
          className="rounded-full"
          onClick={onOpenImport}
        >
          <KeyRound className="size-3" />
          Import browser logins…
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
            Back to the open page
          </Button>
        )}
      </div>
    </div>
  );
}
