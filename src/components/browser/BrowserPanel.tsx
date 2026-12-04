import { useEffect, useState, type FormEvent } from "react";
import { Globe, Plus, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage, type BrowserPage } from "@/lib/api";
import { bootBrowser, closeBrowserPage, focusBrowserPage, openBrowserPage, pagesFor, useBrowser } from "@/lib/browser";
import { cn } from "@/lib/cn";
import { showError } from "@/lib/errorToasts";
import { isArtifactPreviewUrl } from "@/lib/remoteDevProxy";
import { BrowserView } from "./BrowserView";

/**
 * The side panel's browser: the workspace's pages beside the chat. It is the
 * same Chromium the agent drives, so a page the agent opened is here to
 * watch and use, and a page opened here is one the agent can read and act
 * in. Picking a page makes it the workspace's active one, the page the
 * agent's browser commands act on. Pages show as small tabs over the page;
 * with none, an address to open.
 */
export function BrowserPanel({ sessionId, cwd, active }: { sessionId: string; cwd: string; active: boolean }) {
  const state = useBrowser();
  const [artifactPages, setArtifactPages] = useState<BrowserPage[]>([]);
  const pages = [...pagesFor(state.pages, cwd), ...artifactPages];
  const [picked, setPicked] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    void bootBrowser();
  }, []);

  // The page picked here, else the one the browser has in front, else the newest.
  const page = pages.find((p) => p.id === picked || p.browserPageId === picked) ?? pages.find((p) => p.active) ?? pages.at(-1);
  const showStart = adding || !page;

  const opened = (id: string) => {
    setPicked(id);
    setAdding(false);
    if (artifactPages.some((p) => p.id === id)) return;
    // The agent's "current page" follows the reader's pick, so both mean the same page.
    void focusBrowserPage(id).catch((e) => showError("Switch browser page", e));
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
    <div className="flex h-full min-h-0 flex-col" data-testid="panel-browser">
      {pages.length > 0 && (
        <div role="tablist" aria-label="Pages" className="flex h-[37px] shrink-0 items-stretch gap-1 overflow-x-auto scrollbar-none border-b border-hairline px-2">
          {pages.map((p) => {
            const selected = !showStart && p.id === page?.id;
            return (
              <div
                key={p.id}
                className={cn(
                  // The same height and underline as the chat's tab row, so the two lines meet.
                  "group relative flex max-w-[11rem] shrink-0 items-center gap-1 pl-2 pr-0.5 text-xs transition-colors",
                  selected
                    ? "text-foreground after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-t-full after:bg-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <button type="button" role="tab" aria-selected={selected} className="min-w-0 truncate" title={p.url} onClick={() => opened(p.id)}>
                  {p.title || hostOf(p.url) || "New page"}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${p.title || p.url}`}
                  className="flex size-4 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                  onClick={() => closePage(p)}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
          <WithTooltip label="New page">
            <Button variant="ghost" size="icon-xs" aria-label="New page" className="shrink-0 self-center" onClick={() => setAdding(true)}>
              <Plus />
            </Button>
          </WithTooltip>
        </div>
      )}
      <div className="min-h-0 flex-1">
        {showStart ? (
          <StartPage cwd={cwd} onOpened={opened} onOpenArtifact={openArtifact} onCancel={pages.length ? () => setAdding(false) : undefined} />
        ) : (
          page && <BrowserView key={page.id} session={{ id: sessionId }} page={page} active={active} compact />
        )}
      </div>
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

/** No page yet (or a new one): an address, and what this browser is. */
function StartPage({ cwd, onOpened, onOpenArtifact, onCancel }: { cwd: string; onOpened: (id: string) => void; onOpenArtifact?: (url: string) => void; onCancel?: () => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const target = url.trim();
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
  };

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
      <Globe className="size-6 text-faint" aria-hidden />
      <div className="space-y-1">
        <p className="text-sm text-foreground">Open a page beside the chat</p>
        <p className="text-xs leading-relaxed text-muted-foreground">The agent uses this browser too: you can watch it work, and it can see and act in what you open.</p>
      </div>
      <form onSubmit={submit} className="flex w-full max-w-sm items-center gap-1.5 rounded-lg bg-well px-2 hairline focus-within:ring-1 focus-within:ring-ring/40">
        <input
          autoFocus
          aria-label="Address"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && onCancel?.()}
          spellCheck={false}
          placeholder="localhost:5173 or a URL"
          className="h-8 min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-faint"
        />
        <Button type="submit" size="xs" disabled={!url.trim() || busy}>
          {busy ? "Opening…" : "Open"}
        </Button>
      </form>
      {error && (
        <p role="alert" className="max-w-sm text-xs text-destructive">
          {error}
        </p>
      )}
      {onCancel && (
        <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={onCancel}>
          Back to the open page
        </button>
      )}
    </div>
  );
}
