import { useEffect, useState } from "react";
import { fs } from "@/lib/api";
import type { Project, WorkStatus } from "@/types/session";

/** A first message worth offering for this project, and what it starts with in the composer. */
export interface StarterTask {
  id: "web-app" | "plan-idea" | "script" | "conflicts" | "review-changes" | "review-branch" | "explore-codebase" | "find-bug" | "first-tests" | "readme";
  label: string;
  /** What comes back, in a few words. */
  note: string;
  prompt: string;
  /** The part of `prompt` the person has to fill in; it comes selected. */
  selectToken?: string;
}

const TASKS: Record<StarterTask["id"], Omit<StarterTask, "id">> = {
  "web-app": { label: "Build a web app", note: "You describe it, the agent builds a first version", prompt: "Build me a web app that does <describe your app>", selectToken: "<describe your app>" },
  "plan-idea": { label: "Plan an idea", note: "Questions first, then a plan. No code yet", prompt: "Help me plan <your idea>. Ask me what you need to know first, then write a short plan. Do not write code yet.", selectToken: "<your idea>" },
  script: { label: "Write a small script", note: "One file that does one job", prompt: "Write a small script that <what it should do>, and show me how to run it.", selectToken: "<what it should do>" },
  conflicts: { label: "Resolve the conflicts", note: "Goes through each file and says what it kept", prompt: "Resolve the merge conflicts in this checkout. For each file, tell me what you kept and why." },
  "review-changes": { label: "Review my uncommitted changes", note: "Bugs, regressions and missing tests", prompt: "Review my uncommitted changes for bugs, regressions and missing tests. Do not change any files yet." },
  "review-branch": { label: "Review this branch", note: "Everything on it that is not on the base branch", prompt: "Review the commits on this branch against its base branch for bugs, regressions and missing tests. Do not change any files yet." },
  "explore-codebase": { label: "Explain this codebase", note: "How it is built, where to start, how to run it", prompt: "Walk me through this repository: its architecture, the key entry points, and how to run it and its tests." },
  "find-bug": { label: "Find a bug and fix it", note: "One real problem, with a test that proves it", prompt: "Look for one real bug in this repository. Show me how it fails, fix it, and add a test that would have caught it." },
  "first-tests": { label: "Add the first tests", note: "It finds what matters most and covers that", prompt: "This project has no tests that I know of. Set up the usual test runner for it and cover the most important behaviour." },
  readme: { label: "Write a README", note: "What it is, how to run it, how to change it", prompt: "Write a README for this project: what it is, how to set it up and run it, and how it is organised." },
};

const pick = (ids: StarterTask["id"][], limit: number): StarterTask[] => ids.slice(0, limit).map((id) => ({ id, ...TASKS[id] }));

const TESTS = /^(tests?|spec|__tests__|e2e|cypress|playwright\.config\..*|jest\.config\..*|vitest\.config\..*|pytest\.ini|conftest\.py)$/i;
/** Projects that keep their tests beside or inside the code, so that no folder at the top says so. */
const TESTS_INSIDE = /^(src|packages|crates|cmd|internal|lib|app|cargo\.toml|go\.mod)$/i;

/**
 * What to offer first, from what can be seen without an agent: the state of the checkout, then what lies at the top
 * of the folder. `entries` is null while that is not known; nothing is concluded from it then.
 */
export function starterTasks({ project, status, entries, worked = false, limit = 3 }: {
  project: Pick<Project, "kind"> | null;
  status?: WorkStatus | null;
  entries?: readonly string[] | null;
  /** There are sessions in it already, so the person knows it. */
  worked?: boolean;
  limit?: number;
}): StarterTask[] {
  if (!project) return pick(["web-app", "plan-idea", "script"], limit);
  const code = entries?.filter((name) => !name.startsWith(".") && !/^(readme|license|changelog)(\..*)?$/i.test(name));
  if (code && code.length === 0) return pick(["web-app", "plan-idea", "script"], limit);
  const ids: StarterTask["id"][] = [];
  if (status?.conflicted?.length) ids.push("conflicts");
  else if (status?.dirty) ids.push("review-changes");
  if (status?.isRepo && status.branch && status.branch !== status.defaultBranch && (status.aheadOfBase ?? 0) > 0) ids.push("review-branch");
  if (!worked) ids.push("explore-codebase");
  if (code && !entries!.some((name) => TESTS.test(name) || TESTS_INSIDE.test(name))) ids.push("first-tests");
  if (code && !entries!.some((name) => /^readme(\..*)?$/i.test(name))) ids.push("readme");
  ids.push("find-bug");
  if (worked) ids.push("explore-codebase");
  ids.push("plan-idea");
  return pick(ids, limit);
}

/** The names at the top of a project's folder on this computer; null while unknown. */
export function useTopEntries(path: string | null): readonly string[] | null {
  const [known, setKnown] = useState<{ path: string; names: string[] } | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    void fs.listDir(path, "").then(
      (list) => { if (live && Array.isArray(list)) setKnown({ path, names: list.map((entry) => entry.name) }); },
      () => { /* The suggestions that need it are simply not made. */ },
    );
    return () => { live = false; };
  }, [path]);
  return known && known.path === path ? known.names : null;
}
