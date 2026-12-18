import { useCallback, useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, CheckCircle2, Globe, Info, KeyRound, Plus, RefreshCw, Search, TriangleAlert, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Segmented } from "@/components/ui/controls";
import {
  browser as browserApi,
  errorMessage,
  type BrowserImportDomain,
  type BrowserImportSource,
  type BrowserProfile,
} from "@/lib/api";
import type { BrowserImportResult } from "@/lib/browser";
import { cn } from "@/lib/cn";

type ScopeMode = "all" | "selected";

export interface BrowserImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pre-selected TerminalX managed profile ID (defaults to `"default"`). */
  defaultTargetProfile?: string;
  /** Called after a successful import so callers can refresh profiles or tabs. */
  onImported?: (result: BrowserImportResult) => void;
}

/**
 * Import cookies and logged-in sessions from an installed desktop browser
 * (Chrome, Arc, Brave, Edge, Chromium, Vivaldi, Dia, Opera, Firefox) into one
 * of TerminalX's managed browser profiles.
 */
export function BrowserImportDialog({
  open,
  onOpenChange,
  defaultTargetProfile = "default",
  onImported,
}: BrowserImportDialogProps) {
  const [sources, setSources] = useState<BrowserImportSource[]>([]);
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [loadingSources, setLoadingSources] = useState(false);
  const [selectedSourceId, setSelectedSourceId] = useState<string>("");
  const [targetProfile, setTargetProfile] = useState<string>(defaultTargetProfile);

  const [scope, setScope] = useState<ScopeMode>("selected");
  const [domains, setDomains] = useState<BrowserImportDomain[]>([]);
  const [loadingDomains, setLoadingDomains] = useState(false);
  const [domainQuery, setDomainQuery] = useState("");
  const [showAllDomains, setShowAllDomains] = useState(false);
  const [selectedDomains, setSelectedDomains] = useState<Set<string>>(new Set());

  const [creatingProfile, setCreatingProfile] = useState(false);
  const [newProfileLabel, setNewProfileLabel] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);

  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BrowserImportResult | null>(null);

  const loadSourcesAndProfiles = useCallback(async () => {
    setLoadingSources(true);
    setError(null);
    try {
      const [detected, managed] = await Promise.all([
        browserApi.detectImportSources(),
        browserApi.profiles(),
      ]);
      const list = Array.isArray(detected) ? detected : [];
      const profileList = Array.isArray(managed) && managed.length > 0
        ? managed
        : [{ id: "default", label: "Default", created: "" }];
      setSources(list);
      setProfiles(profileList);
      setSelectedSourceId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? ""));
      setTargetProfile((prev) =>
        profileList.some((p) => p.id === prev) ? prev : defaultTargetProfile || profileList[0].id,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingSources(false);
    }
  }, [defaultTargetProfile]);

  useEffect(() => {
    if (!open) return;
    setResult(null);
    setError(null);
    setDomainQuery("");
    setShowAllDomains(false);
    setSelectedDomains(new Set());
    setCreatingProfile(false);
    setNewProfileLabel("");
    void loadSourcesAndProfiles();
  }, [open, loadSourcesAndProfiles]);

  useEffect(() => {
    if (!open || !selectedSourceId) {
      setDomains([]);
      return;
    }
    let active = true;
    setLoadingDomains(true);
    setError(null);
    setResult(null);
    setShowAllDomains(false);
    setSelectedDomains(new Set());
    browserApi
      .listImportDomains(selectedSourceId)
      .then((list) => {
        if (active) setDomains(Array.isArray(list) ? list : []);
      })
      .catch((cause) => {
        if (active) {
          setDomains([]);
          setError(errorMessage(cause));
        }
      })
      .finally(() => {
        if (active) setLoadingDomains(false);
      });
    return () => {
      active = false;
    };
  }, [open, selectedSourceId]);

  const selectedSource = useMemo(
    () => sources.find((s) => s.id === selectedSourceId) ?? null,
    [sources, selectedSourceId],
  );

  const matchingDomains = useMemo(() => {
    const q = domainQuery.trim().toLowerCase();
    if (!q) return domains;
    return domains.filter((d) => d.domain.toLowerCase().includes(q));
  }, [domains, domainQuery]);

  const filteredDomains = useMemo(
    () => (showAllDomains ? matchingDomains : matchingDomains.slice(0, 80)),
    [matchingDomains, showAllDomains],
  );

  const onRadioGroupKeyDown = <T extends string>(
    event: ReactKeyboardEvent<HTMLDivElement>,
    ids: readonly T[],
    current: T,
    onSelect: (id: T) => void,
  ) => {
    if (ids.length < 2) return;
    const idx = ids.indexOf(current);
    const nextIdx =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? (idx + 1) % ids.length
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? (idx - 1 + ids.length) % ids.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? ids.length - 1
              : -1;
    if (nextIdx < 0) return;
    event.preventDefault();
    onSelect(ids[nextIdx]);
    const radios = event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]');
    radios[nextIdx]?.focus();
  };

  const totalCookieCount = useMemo(
    () => domains.reduce((sum, d) => sum + d.count, 0),
    [domains],
  );

  const toggleDomain = (domain: string) => {
    setSelectedDomains((prev) => {
      const next = new Set(prev);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const handleCreateProfile = async () => {
    const label = newProfileLabel.trim();
    if (!label || creatingBusy) return;
    setCreatingBusy(true);
    setError(null);
    try {
      const created = await browserApi.createProfile(label);
      setProfiles((prev) => [...prev.filter((p) => p.id !== created.id), created]);
      setTargetProfile(created.id);
      setNewProfileLabel("");
      setCreatingProfile(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setCreatingBusy(false);
    }
  };

  const canImport =
    Boolean(selectedSourceId) &&
    !importing &&
    !loadingSources &&
    (scope === "all" || selectedDomains.size > 0);

  const handleImport = async () => {
    if (!canImport) return;
    setImporting(true);
    setError(null);
    setResult(null);
    try {
      const domainFilter = scope === "selected" ? [...selectedDomains] : null;
      const outcome = await browserApi.importCookies(selectedSourceId, targetProfile, domainFilter);
      setResult(outcome);
      onImported?.(outcome);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setImporting(false);
    }
  };

  const targetProfileLabel =
    profiles.find((p) => p.id === targetProfile)?.label ?? targetProfile;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        width="max-w-[36rem]"
        data-testid="browser-import-dialog"
        onEscapeKeyDown={(event) => {
          if (creatingProfile) {
            event.preventDefault();
            setCreatingProfile(false);
            setNewProfileLabel("");
            return;
          }
          if (scope === "selected" && domainQuery) {
            event.preventDefault();
            setDomainQuery("");
          }
        }}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-y-auto scrollbar-thin rounded-dialog"
      >
        <div className="space-y-1 pr-6">
          <DialogTitle className="flex items-center gap-2 text-base font-semibold">
            <KeyRound aria-hidden className="size-4 text-muted-foreground" />
            Import browser logins
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
            Copy active cookies from Chrome, Arc, Brave, Edge, or Firefox into TerminalX&apos;s built-in browser so agents can work in your signed-in apps.
          </DialogDescription>
        </div>

        {/* 1. Source browser profile */}
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span id="browser-import-source-label" className="text-xs font-medium text-foreground">
              Source browser profile
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="rounded-full"
              disabled={loadingSources || importing}
              onClick={() => void loadSourcesAndProfiles()}
            >
              {loadingSources ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw className="size-3" />}
              Refresh
            </Button>
          </div>

          {loadingSources ? (
            <div className="flex items-center gap-2 rounded-lg border border-hairline bg-well px-3 py-2.5 text-xs text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-3.5" />
              Scanning installed browsers…
            </div>
          ) : sources.length === 0 ? (
            <div className="rounded-lg border border-hairline bg-well px-3 py-3 text-xs text-muted-foreground">
              No supported browser profiles were found on this computer. Sign in to Chrome, Arc, Brave, Edge, or Firefox first, then refresh.
            </div>
          ) : (
            <div
              className="grid max-h-36 gap-1.5 overflow-y-auto pr-0.5 scrollbar-thin"
              role="radiogroup"
              aria-labelledby="browser-import-source-label"
              onKeyDown={(e) => onRadioGroupKeyDown(e, sources.map((s) => s.id), selectedSourceId, setSelectedSourceId)}
            >
              {sources.map((src) => {
                const active = src.id === selectedSourceId;
                return (
                  <button
                    key={src.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`import-source-${src.id}`}
                    onClick={() => setSelectedSourceId(src.id)}
                    className={cn(
                      "flex min-w-0 items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                      active
                        ? "border-accent/60 bg-selected text-foreground"
                        : "border-hairline bg-well text-muted-foreground hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Globe aria-hidden className="size-3.5 shrink-0 text-faint" />
                      <span className="truncate font-medium text-foreground">{src.browserName}</span>
                      <span className="truncate text-muted-foreground">· {src.profileLabel}</span>
                    </span>
                    {active && <Check aria-hidden className="size-3.5 shrink-0 text-accent" />}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* 2. Site selection */}
        {selectedSource && (
          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                Sites to import
                {domains.length > 0 && (
                  <span className="ml-1.5 font-normal text-muted-foreground">
                    ({domains.length} sites · {totalCookieCount} cookies)
                  </span>
                )}
              </span>
              <Segmented
                aria-label="Import scope"
                value={scope}
                onChange={(v) => setScope(v)}
                options={[
                  { value: "selected", label: "Selected sites" },
                  { value: "all", label: "All sites" },
                ]}
              />
            </div>

            {scope === "selected" && (
              <div className="space-y-2 rounded-lg border border-hairline bg-well p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-1 transition-colors focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40">
                    <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
                    <input
                      aria-label="Filter sites"
                      data-testid="import-domain-search"
                      value={domainQuery}
                      onChange={(e) => setDomainQuery(e.target.value)}
                      placeholder="Search sites…"
                      className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-faint"
                    />
                    {domainQuery && (
                      <button
                        type="button"
                        aria-label="Clear domain filter"
                        onClick={() => setDomainQuery("")}
                        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-faint outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </div>
                  {selectedDomains.size > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="rounded-full"
                      onClick={() => setSelectedDomains(new Set())}
                    >
                      Clear ({selectedDomains.size})
                    </Button>
                  )}
                </div>

                {loadingDomains ? (
                  <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                    <ProcessingMark tone="current" decorative className="size-3.5" />
                    Reading available sites…
                  </div>
                ) : filteredDomains.length === 0 ? (
                  <p className="py-2 text-xs text-muted-foreground">
                    {domains.length === 0 ? "No active cookies found in this profile." : "No domains match your filter."}
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto scrollbar-thin" data-testid="import-domain-list">
                      {filteredDomains.map((item) => {
                        const picked = selectedDomains.has(item.domain);
                        return (
                          <button
                            key={item.domain}
                            type="button"
                            aria-pressed={picked}
                            data-testid={`import-domain-${item.domain}`}
                            onClick={() => toggleDomain(item.domain)}
                            className={cn(
                              "inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                              picked
                                ? "border-accent/70 bg-accent/15 text-foreground"
                                : "border-hairline bg-card text-muted-foreground hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground",
                            )}
                          >
                            {picked && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
                            <span className="max-w-[14rem] truncate font-mono text-2xs">{item.domain}</span>
                            <span className="shrink-0 text-2xs text-faint tabular-nums">{item.count}</span>
                          </button>
                        );
                      })}
                    </div>
                    {matchingDomains.length > 80 && (
                      <div className="flex items-center justify-between gap-2 text-2xs text-faint" data-testid="import-domain-truncated">
                        <span>
                          Showing {filteredDomains.length} of {matchingDomains.length} sites
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          data-testid="import-domain-show-all"
                          onClick={() => setShowAllDomains((prev) => !prev)}
                          className="h-6 rounded-full px-2 text-2xs text-muted-foreground hover:text-foreground"
                        >
                          {showAllDomains ? "Show top 80" : `Show all (${matchingDomains.length})`}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* 3. Destination TerminalX profile */}
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Destination TerminalX profile</span>
            {!creatingProfile && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="rounded-full"
                onClick={() => setCreatingProfile(true)}
              >
                <Plus className="size-3" />
                New profile
              </Button>
            )}
          </div>

          <div
            className="flex flex-wrap gap-1.5"
            role="radiogroup"
            aria-label="Destination TerminalX profile"
            onKeyDown={(e) => onRadioGroupKeyDown(e, profiles.map((p) => p.id), targetProfile, setTargetProfile)}
          >
            {profiles.map((profile) => {
              const active = profile.id === targetProfile;
              return (
                <button
                  key={profile.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setTargetProfile(profile.id)}
                  className={cn(
                    "inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border px-3 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                    active
                      ? "border-accent/70 bg-selected font-medium text-foreground"
                      : "border-hairline bg-well text-muted-foreground hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {active && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
                  <span className="truncate">{profile.label}</span>
                </button>
              );
            })}
          </div>

          {creatingProfile && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                autoFocus
                aria-label="New profile name"
                value={newProfileLabel}
                onChange={(e) => setNewProfileLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateProfile();
                  }
                }}
                placeholder="e.g. Work, Staging, QA"
                className="h-8 min-w-40 flex-1 rounded-md border border-hairline-strong bg-well px-2.5 text-xs outline-none transition-colors focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              />
              <Button
                type="button"
                size="xs"
                className="rounded-full"
                disabled={!newProfileLabel.trim() || creatingBusy}
                onClick={() => void handleCreateProfile()}
              >
                {creatingBusy ? <ProcessingMark tone="current" decorative className="size-3" /> : "Create"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="rounded-full"
                onClick={() => {
                  setCreatingProfile(false);
                  setNewProfileLabel("");
                }}
              >
                Cancel
              </Button>
            </div>
          )}
        </section>

        {/* Privacy note */}
        <p className="text-2xs leading-relaxed text-muted-foreground">
          Reads a temporary snapshot copy so your browser can stay open.
          {selectedSource?.requiresKeychain
            ? " Encrypted Chromium cookies are decrypted locally using your OS credential store (macOS Keychain, Windows DPAPI, or Linux keyring)."
            : ""}
        </p>

        {error && (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}

        {result && (
          <div className="space-y-2">
            <div
              role="status"
              data-testid="browser-import-result"
              className="flex items-center gap-2 rounded-lg border border-add/40 bg-add/10 px-3 py-2 text-xs text-foreground"
            >
              <CheckCircle2 aria-hidden className="size-4 shrink-0 text-add" />
              <span>
                Imported <strong>{result.imported}</strong> {result.imported === 1 ? "cookie" : "cookies"} across{" "}
                <strong>{result.domainsImported}</strong> {result.domainsImported === 1 ? "site" : "sites"} into{" "}
                <strong>{targetProfileLabel}</strong>.
                {result.skipped > 0 ? ` (${result.skipped} skipped)` : ""}
              </span>
            </div>

            {((result.skippedV20 ?? 0) > 0 || result.usedLiveCdp) && (
              <div
                role="status"
                data-testid="browser-import-v20-warning"
                className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
              >
                {(result.skippedV20 ?? 0) > 0 ? (
                  <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
                ) : (
                  <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" />
                )}
                <div className="space-y-0.5">
                  {(result.skippedV20 ?? 0) > 0 && (
                    <p>
                      <strong>{result.skippedV20}</strong> Chrome <code className="font-mono">v20</code> app-bound{" "}
                      {result.skippedV20 === 1 ? "cookie was" : "cookies were"} skipped. To import remaining sessions,
                      import from Firefox or launch Chrome with{" "}
                      <code className="font-mono">--remote-debugging-port=9222</code>.
                    </p>
                  )}
                  {result.usedLiveCdp && (
                    <p className="text-muted-foreground">
                      Used live Chrome DevTools debugging session to read app-bound cookies.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-hairline pt-3">
          <Button type="button" variant="ghost" size="sm" className="rounded-full" onClick={() => onOpenChange(false)}>
            {result ? "Done" : "Cancel"}
          </Button>
          <Button
            type="button"
            size="sm"
            className="rounded-full px-4"
            data-testid="browser-import-submit"
            disabled={!canImport}
            onClick={() => void handleImport()}
          >
            {importing ? (
              <>
                <ProcessingMark size="icon" tone="current" decorative />
                Importing…
              </>
            ) : scope === "selected" ? (
              `Import ${selectedDomains.size || ""} ${selectedDomains.size === 1 ? "site" : "sites"}`.trim()
            ) : (
              "Import all sites"
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
