import { basename, trimTrailingSeparators } from "@/lib/paths";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { actingBotOf } from "@/lib/botChats";
import { getBotStore } from "@/lib/bots";
import { sortSessions, useSessionSelector } from "@/lib/sessions";
import { fetchWorkStatus, peekWorkStatus, resetStartupCachesForTests } from "@/lib/startupCache";
import type { Bot } from "@/types/bots";
import type { Project, SessionEntry } from "@/types/session";

/**
 * Quick chats: sessions with no project. Each runs in a scratch directory of
 * its own under the TerminalX home, or in a folder the reader pointed it at,
 * and has no worktree, branch or base. Everything else about one is an
 * ordinary session, so the same views draw it; this is where they ask what
 * differs.
 */
export const QUICK_CHATS_LABEL = "Quick chats";
export const QUICK_CHAT_LABEL = "Quick chat";

export function isQuickChat(session: Pick<SessionEntry, "kind">): boolean {
  return session.kind === "quick";
}

/** A quick chat's `projectPath` is its scratch directory: it runs there until it is pointed elsewhere. */
export function inScratch(session: Pick<SessionEntry, "kind" | "projectPath" | "cwd">): boolean {
  return isQuickChat(session) && trimmed(session.cwd) === trimmed(session.projectPath);
}

const trimmed = trimTrailingSeparators;
const baseName = basename;

/**
 * Where a quick chat runs, for a label: "Scratch folder", or the folder it was pointed at. A bot's chat runs in its
 * bot's own folder, which is called by the bot's id, so that one is named after the bot.
 */
export function quickChatPlace(session: Pick<SessionEntry, "kind" | "projectPath" | "cwd" | "bot" | "botStarted">, bots: readonly Pick<Bot, "id" | "name">[] = getBotStore().bots): string {
  if (inScratch(session)) return "Scratch folder";
  const folder = baseName(session.cwd);
  const bot = actingBotOf(session);
  if (!bot || folder !== bot) return folder;
  return bots.find((candidate) => candidate.id === bot)?.name || "Bot's folder";
}

/**
 * The name of what a session belongs to: its project's, or "Quick chat". A
 * quick chat's path ends in its own id, which names nothing to a reader.
 */
export function sessionProjectName(session: Pick<SessionEntry, "kind" | "projectPath">, project: Pick<Project, "name"> | null | undefined): string {
  if (isQuickChat(session)) return QUICK_CHAT_LABEL;
  return project?.name ?? baseName(session.projectPath);
}

/** Quick chats in the order the sidebar and the switcher list them: pinned first, then newest. */
export function quickChatsOf(sessions: SessionEntry[], options: { archived?: boolean } = {}): SessionEntry[] {
  return sortSessions(sessions.filter((session) => isQuickChat(session) && (options.archived || !session.archived)));
}

const repositories = new Map<string, boolean>();

/**
 * Whether a session's directory is a Git repository, which is what the
 * Changes, Repo and PR surfaces need.
 *
 * Attached projects supply their kind. Ordinary Chats and other unlisted
 * local sessions need their actual working directory checked, as do quick
 * chats pointed outside their scratch folder. Cloud callers keep their
 * remote Git handling and never probe a path on this computer.
 */
export function useSessionIsGit(session: Pick<SessionEntry, "kind" | "projectPath" | "cwd">, local = true): boolean {
  // Narrow selectors keep tabs from re-rendering when unrelated sessions update.
  const selectProject = useCallback(
    (store: { projects: Project[] }) => store.projects.find((item) => item.path === session.projectPath),
    [session.projectPath],
  );
  const project = useSessionSelector(selectProject);
  const chatsPath = useSessionSelector((store) => store.chatsPath);
  const quick = isQuickChat(session);
  const scratch = inScratch(session);
  const cwd = trimmed(session.cwd);
  const chat = chatsPath != null && trimmed(session.projectPath) === trimmed(chatsPath);
  const probe = local && !scratch && !!cwd && (quick || chat || !project);
  const cachedRepo = cwd ? (repositories.get(cwd) ?? peekWorkStatus(cwd)?.isRepo) : undefined;
  const [known, setKnown] = useState(() => ({ cwd, isRepo: cachedRepo }));
  useEffect(() => {
    if (!probe) return;
    let cancelled = false;
    // Stale-while-revalidate: the last answer draws at once, and the folder is
    // asked again every time a view opens on it, so a folder that became a
    // repository since (the agent ran `git init`) gets its Git panels.
    const cached = repositories.get(cwd) ?? peekWorkStatus(cwd)?.isRepo;
    if (cached !== undefined) repositories.set(cwd, cached);
    setKnown({ cwd, isRepo: cached });
    fetchWorkStatus(cwd, api.workStatus)
      .then((status) => {
        repositories.set(cwd, status.isRepo);
        if (!cancelled) setKnown({ cwd, isRepo: status.isRepo });
      })
      .catch(() => {
        // A failed re-check keeps the last answer; with none, there is no repository to show.
        if (!cancelled) setKnown({ cwd, isRepo: cached ?? false });
      });
    return () => {
      cancelled = true;
    };
  }, [probe, cwd]);
  if (probe) return (known.cwd === cwd ? known.isRepo : repositories.get(cwd)) === true;
  if (quick) return false;
  return project?.kind !== "folder";
}

/** Tests only. */
export function resetQuickChatRepositories() {
  repositories.clear();
  resetStartupCachesForTests();
}
