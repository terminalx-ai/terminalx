import { useEffect, useMemo, useState, type KeyboardEvent, type RefObject } from "react";
import { Bookmark, FileText, SlashSquare } from "@/icons";
import { files as filesApi, type FileHit } from "@/lib/api";
import { localCommands } from "@/lib/localCommands";
import { getActivePluginSlashCommands, useMarketplacePlugins } from "@/lib/marketplacePlugins";
import { tokenAtCaret } from "@/lib/pickers";
import { loadSnippets, matchSnippets, useSnippets } from "@/lib/snippets";
import type { ComposerCommandList, ComposerFiles } from "@/lib/cloudComposer";
import { CaretPopover } from "@/components/chat/CaretPopover";
import { PickerMenu, type PickerItem } from "@/components/chat/PickerMenu";
import { PluginGlyph } from "@/components/skills/PluginLogo";

const NO_COMMANDS: ComposerCommandList = { commands: [], note: null };
const SNIPPET_PREFIX = "snippet:";

/** Per-repo file search cache so `@` queries against a project root stay fast across sessions (PRO-208). */
const repoFileCache = new Map<string, Map<string, FileHit[]>>();
const MAX_QUERIES_PER_REPO = 40;

export function resetNewSessionFileCache(): void {
  repoFileCache.clear();
}

function cachedFileHits(cwd: string, query: string): FileHit[] | undefined {
  return repoFileCache.get(cwd)?.get(query);
}

function storeFileHits(cwd: string, query: string, hits: FileHit[]): void {
  let byQuery = repoFileCache.get(cwd);
  if (!byQuery) {
    byQuery = new Map();
    repoFileCache.set(cwd, byQuery);
  }
  byQuery.delete(query);
  byQuery.set(query, hits);
  if (byQuery.size > MAX_QUERIES_PER_REPO) {
    const oldest = byQuery.keys().next().value;
    if (oldest !== undefined) byQuery.delete(oldest);
  }
}

/**
 * Reuses `PickerMenu` (portalled through `CaretPopover` so it is never clipped
 * by the new-session card's `overflow-hidden`) for `/` commands, `@` files,
 * and `;` snippets against the selected project root, cached per repo (PRO-208).
 */
export function useNewSessionPicker({
  enabled = true,
  cwd,
  remoteFiles = null,
  harness,
  draft,
  caret,
  onChange,
  field,
  onCaret,
}: {
  enabled?: boolean;
  cwd: string | null;
  /** Optional remote project file source (paired SSH machine or BYOC cloud workspace) for `@` mentions. */
  remoteFiles?: ComposerFiles | null;
  harness: string | null;
  draft: string;
  caret: number;
  onChange: (text: string) => void;
  field: RefObject<HTMLTextAreaElement | null>;
  onCaret: (caret: number) => void;
}) {
  const token = useMemo(() => (enabled ? tokenAtCaret(draft, caret) : null), [enabled, draft, caret]);
  const tokenKind = token?.kind === "slash" || token?.kind === "mention" || token?.kind === "snippet" ? token.kind : null;
  const fileSourceKey = remoteFiles ? `remote:${remoteFiles.key}` : cwd;
  const canMentionFiles = enabled && !!fileSourceKey;
  const key = tokenKind && token ? JSON.stringify([fileSourceKey, harness, tokenKind, token.start, token.query]) : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selection, setSelection] = useState({ key: "", row: 0 });
  const [fileResult, setFileResult] = useState<{ key: string; hits: FileHit[] } | null>(null);
  const snippets = useSnippets();

  useEffect(() => {
    void loadSnippets();
  }, []);

  const commandSource = useMemo(
    () => (cwd && harness ? localCommands(cwd, harness) : null),
    [cwd, harness],
  );
  const [commandList, setCommandList] = useState<ComposerCommandList>(() => commandSource?.known() ?? NO_COMMANDS);

  useEffect(() => {
    if (!commandSource) {
      setCommandList(NO_COMMANDS);
      return;
    }
    const known = commandSource.known();
    setCommandList(known ?? NO_COMMANDS);
    let live = true;
    commandSource
      .load()
      .then((list) => {
        if (live) setCommandList(list && Array.isArray(list.commands) ? list : NO_COMMANDS);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [commandSource]);

  const mentionOpen = tokenKind === "mention" && canMentionFiles && key !== null && key !== dismissed;
  const mentionQuery = mentionOpen && token ? token.query : null;

  useEffect(() => {
    if (!mentionOpen || !fileSourceKey || mentionQuery === null || !key) return;
    const hit = cachedFileHits(fileSourceKey, mentionQuery);
    if (hit) {
      setFileResult({ key, hits: hit });
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      const request = remoteFiles
        ? remoteFiles.search(mentionQuery, 30)
        : filesApi.search(cwd!, mentionQuery, 30);
      request
        .then((hits) => {
          storeFileHits(fileSourceKey, mentionQuery, hits);
          if (live) setFileResult({ key, hits });
        })
        .catch(() => {
          if (live) setFileResult({ key, hits: [] });
        });
    }, 60);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, fileSourceKey, cwd, remoteFiles, mentionQuery, key]);

  const marketplacePlugins = useMarketplacePlugins();
  const pluginCommands = useMemo(() => getActivePluginSlashCommands(marketplacePlugins), [marketplacePlugins]);
  const commands = commandList?.commands ?? [];
  const open =
    enabled &&
    key !== null &&
    key !== dismissed &&
    (tokenKind === "mention"
      ? canMentionFiles
      : tokenKind === "snippet"
        ? snippets.length > 0
        : tokenKind === "slash" && (commands.length > 0 || pluginCommands.length > 0 || snippets.length > 0 || !!commandList?.note));

  const hits = mentionOpen && fileSourceKey ? (cachedFileHits(fileSourceKey, mentionQuery!) ?? fileResult?.hits ?? []) : [];
  const loadingFiles = mentionOpen && !!fileSourceKey && !cachedFileHits(fileSourceKey, mentionQuery!) && fileResult?.key !== key;

  const items: PickerItem[] = useMemo(() => {
    if (!open || !token) return [];
    if (token.kind === "mention") {
      return hits.map((hit) => ({
        id: hit.path,
        label: hit.name,
        detail: hit.path,
        ariaLabel: hit.path,
        icon: <FileText className="size-3.5" />,
      }));
    }
    if (token.kind === "snippet") {
      return matchSnippets(snippets, token.query).map((snippet) => ({
        id: `${SNIPPET_PREFIX}${snippet.id}`,
        label: `;${snippet.keyword}`,
        detail: snippet.body.split("\n")[0],
        hint: snippet.name !== snippet.keyword ? snippet.name : "Snippet",
        icon: <Bookmark className="size-3.5" />,
      }));
    }
    if (token.kind === "slash") {
      const q = token.query.toLowerCase();
      const pluginItems: PickerItem[] = pluginCommands
        .filter((cmd) => cmd.name.toLowerCase().includes(q) || cmd.pluginTitle.toLowerCase().includes(q))
        .map((cmd) => ({
          id: cmd.name,
          label: `/${cmd.name}`,
          detail: cmd.description,
          hint: cmd.pluginTitle,
          group: "Plugins",
          icon: <PluginGlyph name={cmd.pluginName} icon={cmd.icon} tint={cmd.tint} className="size-3.5" />,
        }));
      const pluginNames = new Set(pluginItems.map((item) => item.id.toLowerCase()));
      const saved = snippets
        .filter((snippet) => snippet.keyword.includes(q) || snippet.name.toLowerCase().includes(q))
        .map((snippet) => ({
          id: `${SNIPPET_PREFIX}${snippet.id}`,
          label: `/${snippet.keyword}`,
          detail: snippet.body.split("\n")[0],
          hint: "Snippet",
          icon: <Bookmark className="size-3.5" />,
        }));
      const cmds = commands
        .filter((c) => !pluginNames.has(c.name.toLowerCase()) && c.name.toLowerCase().includes(q))
        .slice(0, 30)
        .map((c) => ({
          id: c.name,
          label: `/${c.name}`,
          detail: c.description,
          hint: c.argumentHint ?? (c.source !== "builtin" ? c.source : undefined),
          icon: <SlashSquare className="size-3.5" />,
        }));
      return [...pluginItems, ...saved, ...cmds];
    }
    return [];
  }, [open, token, hits, snippets, commands, pluginCommands]);

  const highlighted = selection.key === key ? Math.min(selection.row, Math.max(items.length - 1, 0)) : 0;
  const highlight = (row: number) => setSelection({ key: key ?? "", row });

  const pick = (item: PickerItem) => {
    if (!token) return;
    let replacement: string;
    if ((token.kind === "slash" || token.kind === "snippet") && item.id.startsWith(SNIPPET_PREFIX)) {
      const found = snippets.find((s) => `${SNIPPET_PREFIX}${s.id}` === item.id);
      if (!found) return;
      replacement = found.body;
    } else if (token.kind === "slash") {
      replacement = `/${item.id} `;
    } else {
      replacement = `@${/\s/.test(item.id) ? JSON.stringify(item.id) : item.id} `;
    }
    const next = draft.slice(0, token.start) + replacement + draft.slice(caret);
    onChange(next);
    const pos = token.start + replacement.length;
    onCaret(pos);
    requestAnimationFrame(() => {
      if (!field.current || field.current.value !== next) return;
      field.current.focus({ preventScroll: true });
      field.current.setSelectionRange(pos, pos);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(key);
      return true;
    }
    if (!items.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      highlight((highlighted + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      pick(items[highlighted]);
      return true;
    }
    return false;
  };

  const startMention = () => {
    const next = draft + (draft && !/\s$/.test(draft) ? " " : "") + "@";
    onChange(next);
    setDismissed(null);
    onCaret(next.length);
    requestAnimationFrame(() => {
      field.current?.focus({ preventScroll: true });
      field.current?.setSelectionRange(next.length, next.length);
    });
  };

  const startSlash = () => {
    const next = draft.startsWith("/") ? draft : `/${draft}`;
    const spaceAt = next.indexOf(" ");
    const pos = draft.startsWith("/") ? (spaceAt === -1 ? next.length : spaceAt) : 1;
    onChange(next);
    setDismissed(null);
    onCaret(pos);
    requestAnimationFrame(() => {
      field.current?.focus({ preventScroll: true });
      field.current?.setSelectionRange(pos, pos);
    });
  };

  const title = tokenKind === "slash" ? "Commands" : tokenKind === "snippet" ? "Snippets" : "Files";
  const empty =
    tokenKind === "slash"
      ? "No matching command"
      : tokenKind === "snippet"
        ? `No snippets match ;${token?.query ?? ""}`
        : loadingFiles
          ? "Searching files…"
          : "No matching file";

  return {
    open,
    startMention,
    startSlash,
    onKeyDown,
    menu:
      open && token && key ? (
        <CaretPopover
          field={field}
          index={token.start}
          anchorKey={JSON.stringify([fileSourceKey, tokenKind, token.start])}
          label={title}
          onDismiss={() => setDismissed(key)}
          testId={tokenKind === "mention" ? "file-mention-popover" : "new-session-picker-popover"}
        >
          <PickerMenu
            embedded
            items={items}
            highlighted={highlighted}
            onPick={pick}
            onHover={highlight}
            title={title}
            empty={empty}
            note={tokenKind === "slash" ? commandList.note : null}
          />
        </CaretPopover>
      ) : null,
  };
}
