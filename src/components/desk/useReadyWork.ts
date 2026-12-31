import { useCallback, useEffect, useRef, useState } from "react";
import type { PullRequest } from "@/lib/api";
import { proofOf, provesSomething, type Proof } from "@/lib/deskProof";
import { localGitSource } from "@/lib/gitSource";
import { useDocumentVisible } from "@/lib/recoveryReports";
import { sessionPrs, type SessionPr } from "@/lib/sessionPrs";
import { parseGithubPrTarget, verifyPr } from "@/lib/verifyPr";
import type { SessionEntry } from "@/types/session";

/** How often a row that is on screen looks at GitHub again, and how often while something runs there or here. */
const AGAIN_MS = 60_000;
const SOON_MS = 10_000;
/** How old a reading may be to merge on, as the pull request panel has it: it reads again this often while it is seen. */
const MERGE_ON_MS = 30_000;
/** How often for one far down a long list. */
const FURTHER_MS = 5 * 60_000;

/**
 * Whether a row is on the screen, or nearly: what it needs is there when it is scrolled to. The margin counts from the
 * edge of what scrolls (`data-desk-scroll`); from the window's it would be cut off with the rows. True where the page cannot tell.
 */
export function useInSight(element: HTMLElement | null): boolean {
  const blind = typeof IntersectionObserver === "undefined";
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (blind || !element) return;
    const observer = new IntersectionObserver((entries) => setSeen(entries.at(-1)!.isIntersecting), { root: element.closest("[data-desk-scroll]"), rootMargin: "200px" });
    observer.observe(element);
    return () => { observer.disconnect(); setSeen(false); };
  }, [blind, element]);
  return blind || seen;
}

export interface ReadyWork {
  /** The session's own open pull request, as GitHub has it. Null while it is read, where there is none, and where it cannot be read. */
  row: SessionPr | null;
  pr: PullRequest | null;
  /** It is one of several that build on each other: which of them to merge is asked where the stack is shown. */
  stacked: boolean;
  /** Whether it is one of a stack could not be found out: merging it alone might not be what is meant. */
  stackUnread: boolean;
  proof: Proof;
  recorded: boolean;
  /** The proof passed without having tried anything. */
  empty: boolean;
  /** Every part was read, and none of it is from before the last thing done here. */
  fresh: boolean;
  /** The pull requests of this chat that GitHub has as merged. */
  merged: readonly number[];
  /** GitHub, or the record of proofs, could not be read. */
  error: string | null;
}

const NOTHING: ReadyWork = { row: null, pr: null, stacked: false, stackUnread: false, proof: { state: "none" }, recorded: false, empty: false, fresh: false, merged: [], error: null };

/**
 * The pull request of a finished chat on this computer and what proves it, read the way its own panel reads it. Only
 * for rows that are on screen: `session` is null for a chat with no open pull request, and nothing is asked then. A row
 * that is out of sight asks nothing either; what it knew stays, and is read again when it is seen, if it is old by then.
 * A window that was hidden reads at once when it is seen again. `asking`: somebody is asked whether to merge, so what
 * is said has to be as new as the panel's; `current` tells that at the press itself, also after the computer slept.
 */
export function useReadyWork(session: Pick<SessionEntry, "id" | "cwd" | "branch"> | null, { seen = true, further = false, asking = false }: { seen?: boolean; further?: boolean; asking?: boolean } = {}): ReadyWork & { again: () => void; current: () => boolean } {
  const [work, setWork] = useState<ReadyWork>(NOTHING);
  const [turn, setTurn] = useState(0);
  /** When the last reading ended; 0 for none that still counts. */
  const readAt = useRef(0);
  const again = useCallback(() => { setWork((before) => ({ ...before, fresh: false })); readAt.current = 0; setTurn((count) => count + 1); }, []);
  const id = session?.id ?? "";
  const cwd = session?.cwd ?? "";
  const branch = session?.branch ?? null;
  const current = useCallback(() => Date.now() - readAt.current <= MERGE_ON_MS + 1_000, []);
  const soon = useRef(false);
  const visible = useDocumentVisible();
  useEffect(() => { readAt.current = 0; setWork(NOTHING); }, [id, cwd, branch]);
  useEffect(() => {
    if (visible) return;
    // Nothing is read meanwhile, and whatever happens on GitHub happens unseen.
    readAt.current = 0;
    setWork((before) => (before.fresh ? { ...before, fresh: false } : before));
  }, [visible]);
  useEffect(() => {
    if (!id || !cwd || !branch || !seen || !visible) return;
    let live = true;
    let timer: number | undefined;
    const read = async () => {
      // As in the panel: nobody says yes to what is just being looked up again.
      if (asking) setWork((before) => (before.fresh ? { ...before, fresh: false } : before));
      const source = localGitSource(cwd);
      try {
        const { rows, error } = await sessionPrs(source, id, branch, () => live);
        const row = rows.find((candidate) => candidate.current && candidate.pr?.state === "OPEN" && candidate.pr.head === branch) ?? null;
        const pr = row?.pr ?? null;
        const target = pr && parseGithubPrTarget(pr.url);
        let stackUnread = false;
        const [stack, runs] = await Promise.all([
          pr && target && source.prStack ? source.prStack(pr.number).catch(() => { stackUnread = true; return null; }) : null,
          pr && target ? verifyPr.listRuns({ repoSlug: target.repoSlug, prNumber: pr.number }).then((list) => (Array.isArray(list) ? list : []), (): null => null) : [],
        ]);
        const proof = proofOf(runs ?? [], pr?.headSha);
        // Only a proof that is said to have passed or failed is asked what it did, and for its recording.
        const record = proof.state === "passed" || proof.state === "failed" ? await verifyPr.status(proof.run.runId).catch(() => null) : null;
        const recorded = record?.walkthrough?.mode === "video" && !!record.walkthrough.videoPath;
        const empty = proof.state === "passed" && !provesSomething(proof.run, record?.request?.checklist);
        if (!live) return;
        readAt.current = Date.now();
        soon.current = proof.state === "running" || !!pr?.checks.some((check) => ["pending", "in_progress", "queued"].includes(check.state));
        const failed = error ?? rows.find((candidate) => candidate.error)?.error ?? (runs ? null : "The record of proofs could not be read.");
        setWork({ row, pr, stacked: !!stack && stack.items.filter((item) => item.state === "OPEN").length > 1, stackUnread, proof, recorded, empty, fresh: !failed, merged: rows.flatMap((candidate) => (candidate.pr?.state === "MERGED" ? [candidate.pr.number] : [])), error: failed });
      } catch (cause) {
        if (!live) return;
        readAt.current = Date.now();
        setWork((before) => ({ ...before, fresh: false, error: source.errorMessage(cause) }));
      }
    };
    const pace = () => (soon.current ? SOON_MS : asking ? MERGE_ON_MS : further ? FURTHER_MS : AGAIN_MS);
    const go = () => void read().finally(() => { if (live) timer = window.setTimeout(go, pace()); });
    const wait = readAt.current ? readAt.current + pace() - Date.now() : 0;
    if (wait > 0) timer = window.setTimeout(go, wait); else go();
    return () => { live = false; window.clearTimeout(timer); };
  }, [id, cwd, branch, turn, seen, further, visible, asking]);
  return { ...work, again, current };
}
