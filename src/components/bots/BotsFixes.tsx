import { useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, RotateCw, Wrench } from "@/icons";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Button } from "@/components/ui/button";
import { Fold, FoldBody } from "@/components/ui/Fold";
import { Blank, NeedsYou, Notice, Page, Row, Rows, Section, StateWord, Toolbar, type NeedsYouItem } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { useMinute } from "@/lib/statusTime";
import { errorMessage } from "@/lib/api";
import { botFixesApi, filesChangedLabel, fixStateWord, needsYouNote, suggestedNote, useBotFixes } from "@/lib/botFixes";
import { useBotStore } from "@/lib/bots";
import { restartRequired } from "@/lib/machines";
import { openNewSessionWithPrompt } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { BotFix } from "@/types/botFixes";

/** Below this many fixes everything fits on one screen, so Search stays out of the way. */
const SEARCH_FROM = 8;

function openPullRequestUrl(url: string) {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  void openUrl(trimmed).catch(() => {
    /* outside a desktop window there is no external opener */
  });
}

function buildFixPullRequestPrompt(fix: BotFix): string {
  const lines = [
    `Apply this bot-suggested fix and open a pull request: ${fix.title}`,
    "",
    `Summary: ${fix.summary}`,
  ];
  if (fix.project) {
    lines.push(`Project: ${fix.project}`);
  }
  if (fix.filesChanged.length > 0) {
    lines.push(`Files: ${fix.filesChanged.join(", ")}`);
  }
  if (fix.diffPreview) {
    lines.push("", "Suggested diff:", "```diff", fix.diffPreview, "```");
  }
  lines.push("", "Verify the change with the project's tests and open a pull request when checks pass.");
  return lines.join("\n");
}

function matchesQuery(fix: BotFix, query: string): boolean {
  if (!query) return true;
  const hay = [fix.title, fix.summary, fix.project ?? "", ...fix.bots, ...fix.filesChanged].join(" ").toLowerCase();
  return hay.includes(query);
}

/**
 * Bots → Fixes: recurring friction and suggested fixes logged by bots.
 *
 * `needs_you` items sit once in the top NeedsYou hairline strip (never duplicated below).
 * `suggested` and `in_review` items sit in the Suggested section as calm borderless rows.
 * `applied` items sit in a collapsed Applied fold with no right-hand subtitle.
 */
export function BotsFixes() {
  const { bots } = useBotStore();
  const { list, error, reload } = useBotFixes();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, "dismiss" | "apply" | "markApplied">>({});
  const [rowError, setRowError] = useState<Record<string, string | null>>({});

  const visibleFixes = useMemo(
    () => (list?.fixes ?? []).filter((fix) => fix.state !== "dismissed"),
    [list],
  );
  const words = query.trim().toLowerCase();
  const filtered = useMemo(
    () => visibleFixes.filter((fix) => matchesQuery(fix, words)),
    [visibleFixes, words],
  );

  const needsYouFixes = useMemo(
    () => filtered.filter((fix) => fix.state === "needs_you"),
    [filtered],
  );
  const suggestedFixes = useMemo(
    () => filtered.filter((fix) => fix.state !== "needs_you" && fix.state !== "applied" && fix.state !== "dismissed"),
    [filtered],
  );
  const appliedFixes = useMemo(
    () => filtered.filter((fix) => fix.state === "applied"),
    [filtered],
  );

  const toggle = (id: string) => {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const act = (fix: BotFix, kind: "dismiss" | "apply" | "markApplied") => {
    setBusy((prev) => ({ ...prev, [fix.id]: kind }));
    setRowError((prev) => ({ ...prev, [fix.id]: null }));
    if (kind === "apply") {
      if (fix.prUrl) {
        openPullRequestUrl(fix.prUrl);
      } else {
        openNewSessionWithPrompt(buildFixPullRequestPrompt(fix));
      }
    }
    const call =
      kind === "dismiss"
        ? botFixesApi.dismiss(fix.id)
        : botFixesApi.apply(fix.id, { markApplied: kind === "markApplied" });
    call
      .then(
        () => reload(),
        (cause) => setRowError((prev) => ({ ...prev, [fix.id]: errorMessage(cause) })),
      )
      .finally(() => {
        setBusy((prev) => {
          const next = { ...prev };
          delete next[fix.id];
          return next;
        });
      });
  };

  const needsYouItems: NeedsYouItem[] = needsYouFixes.map((fix) => {
    const active = busy[fix.id];
    const isOpen = !!expanded[fix.id];
    const err = rowError[fix.id];
    return {
      id: fix.id,
      title: fix.title,
      note: needsYouNote(fix, bots),
      onOpen: () => toggle(fix.id),
      actions: (
        <>
          <Button
            variant="ghost"
            size="sm"
            busy={active === "dismiss"}
            disabled={!!active}
            onClick={() => act(fix, "dismiss")}
            data-testid="bots-fix-dismiss"
          >
            Dismiss
          </Button>
          <Button
            variant="secondary"
            size="sm"
            busy={active === "apply"}
            disabled={!!active}
            onClick={() => act(fix, "apply")}
            data-testid="bots-fix-open-pr"
          >
            Open pull request
          </Button>
        </>
      ),
      detail: (
        <>
          <FoldBody open={isOpen} className="flex flex-col gap-2 pt-1">
            <p className="text-support text-muted-foreground" data-testid="bots-fix-summary">{fix.summary}</p>
            {(fix.filesChanged.length > 0 || fix.diffPreview) && <ChangesFold fix={fix} />}
          </FoldBody>
          {err && <p role="alert" className="mt-1 text-body text-destructive">{err}</p>}
        </>
      ),
    };
  });

  const none = !!list && visibleFixes.length === 0 && list.unreadable === 0;
  const emptySearch = !!list && visibleFixes.length > 0 && filtered.length === 0;

  return (
    <Page width="wide" className="gap-8 pt-2 @min-[640px]/page:pt-3" data-testid="bots-fixes">
      <h2 className="sr-only">Fixes</h2>

      {error ? (
        restartRequired(error) ? (
          <MachineHostError error={error} onRestarted={reload} />
        ) : (
          <div data-testid="bots-fixes-error">
            <Notice
              tone="failed"
              title="Couldn't read the fixes"
              action={<Button variant="outline" size="sm" onClick={reload}><RotateCw /> Try again</Button>}
            >
              {error}
            </Notice>
          </div>
        )
      ) : !list ? (
        <p role="status" className="flex items-center gap-2 text-support text-muted-foreground" data-testid="bots-fixes-reading">
          <ProcessingMark tone="current" decorative className="size-3.5" /> Reading the fixes…
        </p>
      ) : (
        <>
          {list.unreadable > 0 && (
            <div data-testid="bots-fixes-unreadable">
              <Notice tone="attention">
                {list.unreadable === 1
                  ? "1 fix was saved by a newer TerminalX and can't be shown here. Update the app to see it."
                  : `${list.unreadable} fixes were saved by a newer TerminalX and can't be shown here. Update the app to see them.`}
              </Notice>
            </div>
          )}

          {none ? (
            <Blank icon={Wrench} title="No fixes yet" data-testid="bots-fixes-empty">
              When your bots run into the same friction more than once, they log a suggested fix here so you can review it and open a pull request.
            </Blank>
          ) : (
            <>
              <NeedsYou items={needsYouItems} />

              {visibleFixes.length >= SEARCH_FROM && (
                <Toolbar search={query} onSearch={setQuery} placeholder="Find a fix" />
              )}

              {emptySearch ? (
                <Blank title="No fix matches" action={<Button variant="secondary" onClick={() => setQuery("")}>Show every fix</Button>} />
              ) : (
                <>
                  {suggestedFixes.length > 0 && (
                    <Section title="Suggested">
                      <Rows label="Suggested fixes" data-testid="bots-fixes-suggested">
                        {suggestedFixes.map((fix) => (
                          <FixRow
                            key={fix.id}
                            fix={fix}
                            isOpen={!!expanded[fix.id]}
                            active={busy[fix.id]}
                            error={rowError[fix.id] ?? null}
                            onToggle={() => toggle(fix.id)}
                            onAct={(kind) => act(fix, kind)}
                          />
                        ))}
                      </Rows>
                    </Section>
                  )}

                  {appliedFixes.length > 0 && (
                    <Section fold title="Applied" count={appliedFixes.length} data-testid="bots-fixes-applied">
                      <Rows label="Applied fixes">
                        {appliedFixes.map((fix) => (
                          <FixRow
                            key={fix.id}
                            fix={fix}
                            muted
                            isOpen={!!expanded[fix.id]}
                            active={busy[fix.id]}
                            error={rowError[fix.id] ?? null}
                            onToggle={() => toggle(fix.id)}
                            onAct={(kind) => act(fix, kind)}
                          />
                        ))}
                      </Rows>
                    </Section>
                  )}
                </>
              )}
            </>
          )}
        </>
      )}
    </Page>
  );
}

function FixRow({
  fix,
  muted = false,
  isOpen,
  active,
  error,
  onToggle,
  onAct,
}: {
  fix: BotFix;
  muted?: boolean;
  isOpen: boolean;
  active?: "dismiss" | "apply" | "markApplied";
  error: string | null;
  onToggle: () => void;
  onAct: (kind: "dismiss" | "apply" | "markApplied") => void;
}) {
  useMinute();
  const word = fixStateWord(fix.state);
  const when = relativeTime(fix.updatedAt);
  return (
    <Row
      data-testid="bots-fix-row"
      data-fix={fix.id}
      data-state={fix.state}
      muted={muted}
      title={fix.title}
      note={suggestedNote(fix)}
      state={<StateWord tone={word.tone}>{word.label}</StateWord>}
      meta={when ? <span title={new Date(fix.updatedAt).toLocaleString()}>{when}</span> : undefined}
      expanded={isOpen}
      onOpen={onToggle}
    >
      <FoldBody open={isOpen} className="flex flex-col gap-2 pt-1">
        <p className="text-support text-muted-foreground" data-testid="bots-fix-summary">{fix.summary}</p>
        {(fix.filesChanged.length > 0 || fix.diffPreview) && <ChangesFold fix={fix} />}
        {fix.state !== "applied" && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {fix.state === "in_review" ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  busy={active === "markApplied"}
                  disabled={!!active}
                  onClick={() => onAct("markApplied")}
                >
                  Mark applied
                </Button>
                {fix.prUrl && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => openPullRequestUrl(fix.prUrl!)}
                  >
                    <ExternalLink aria-hidden /> View pull request
                  </Button>
                )}
              </>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                busy={active === "apply"}
                disabled={!!active}
                onClick={() => onAct("apply")}
              >
                Open pull request
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              busy={active === "dismiss"}
              disabled={!!active}
              onClick={() => onAct("dismiss")}
            >
              Dismiss
            </Button>
          </div>
        )}
        {fix.state === "applied" && fix.prUrl && (
          <div className="pt-1">
            <Button variant="link" size="xs" className="px-0" onClick={() => openPullRequestUrl(fix.prUrl!)}>
              <ExternalLink aria-hidden /> View pull request
            </Button>
          </div>
        )}
      </FoldBody>
      {error && <p role="alert" className="mt-1 text-body text-destructive">{error}</p>}
    </Row>
  );
}

/** Folded disclosure for changed files and compact diff preview — never an inline diff slab at rest. */
function ChangesFold({ fix }: { fix: BotFix }) {
  return (
    <Fold label={filesChangedLabel(fix.filesChanged)} lazy testId="bots-fix-changes-fold">
      <div className="flex flex-col gap-2 pt-1.5">
        {fix.filesChanged.length > 0 && (
          <ul className="flex flex-col gap-0.5 font-mono text-code text-muted-foreground">
            {fix.filesChanged.map((file) => (
              <li key={file} className="truncate">{file}</li>
            ))}
          </ul>
        )}
        {fix.diffPreview && (
          <pre className="tx-quiet max-h-60 overflow-auto rounded-lg p-3 font-mono text-code leading-relaxed text-muted-foreground">
            {fix.diffPreview}
          </pre>
        )}
      </div>
    </Fold>
  );
}
