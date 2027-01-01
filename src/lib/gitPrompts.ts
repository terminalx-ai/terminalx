/**
 * Prompt builders and URL helpers for agent-driven Git/PR actions (PRO-253).
 */
import { getPrefs } from "@/lib/prefs";

export interface CreatePrPromptInput {
  branch?: string | null;
  base?: string | null;
  remote?: string | null;
  draft?: boolean;
  title?: string | null;
  body?: string | null;
  templatePath?: string | null;
  extraInstructions?: string | null;
  /** Whether the agent may stack pull requests; what the person chose in Settings when left out. */
  mayStack?: boolean;
}

/** What "Let agents stack pull requests" (Settings, Git) tells the agent that is to open one. */
export const STACK_INSTRUCTIONS =
  "You may split this work into pull requests that build on each other, with `gh stack`, when that makes them easier to review. If `gh stack` is not installed, open one pull request and say so.";

/** What the person wants every pull request to follow: their own words, and whether it may be a stack. */
export function createPrInstructions(own?: string | null, mayStack = getPrefs().useStackedPrs): string {
  return [own?.trim(), mayStack && STACK_INSTRUCTIONS].filter(Boolean).join("\n\n");
}

/**
 * Build the agent prompt for creating a PR: commit any uncommitted work,
 * `push -u`, review the diff, then `gh pr create` with a title under 80 chars
 * and a body of at most five sentences following `.github/pull_request_template.md`
 * when present.
 */
export function buildCreatePrPrompt(input: CreatePrPromptInput = {}): string {
  const remote = input.remote?.trim() || "origin";
  const branch = input.branch?.trim();
  const base = input.base?.trim();
  const draftFlag = input.draft ? " --draft" : "";
  const baseFlag = base ? ` --base ${base}` : "";
  const pushCmd = branch ? `git push -u ${remote} ${branch}` : `git push -u ${remote} HEAD`;
  const diffTarget = base ? `${remote}/${base}...HEAD` : `${remote}/HEAD...HEAD`;

  const titleRule = input.title?.trim()
    ? `Use this exact title: ${JSON.stringify(input.title.trim())}.`
    : "Write a concise title under 80 characters.";

  const bodyRule = input.body?.trim()
    ? `Use this exact description:\n${input.body.trim()}`
    : input.templatePath
      ? `Follow \`${input.templatePath}\` for the structure, keeping the body concise (up to five sentences of prose).`
      : "Write a concise body of up to five sentences summarizing what changed and why. If `.github/pull_request_template.md` is present in the repo, follow its structure.";

  const lines = [
    `Create a${input.draft ? " draft" : ""} pull request${branch ? ` for branch \`${branch}\`` : ""}${base ? ` into \`${base}\`` : ""}.`,
    "1. Check `git status`. If there are uncommitted changes, stage and commit them with a clear message.",
    `2. Push the branch with \`${pushCmd}\`.`,
    `3. Review the full diff (\`git diff ${diffTarget}\`) and commits on this branch.`,
    `4. Open the PR with \`gh pr create${baseFlag}${draftFlag}\`. ${titleRule} ${bodyRule}`,
    "5. Report the created PR URL when done. Do not merge the pull request.",
  ];

  const extra = createPrInstructions(input.extraInstructions, input.mayStack);
  if (extra) {
    lines.push("", "Additional PR instructions:", extra);
  }
  return lines.join("\n");
}

/**
 * Build the agent prompt for the header "Commit and push" action (PRO-253).
 */
export function buildCommitAndPushPrompt(branch?: string | null, remote = "origin"): string {
  const pushCmd = branch ? `git push -u ${remote} ${branch}` : `git push -u ${remote} HEAD`;
  return [
    "Review the uncommitted changes in this checkout (`git status` and `git diff`).",
    "Stage and commit them with a clear commit message, then push the branch with `" + pushCmd + "`.",
    "Do not force push, open a pull request, or merge anything. Report the commit hash and push result.",
  ].join("\n");
}

/**
 * Build the agent prompt for Pull latest when fast-forward is not possible (PRO-253).
 * Follows Git's `pull.rebase` configuration.
 */
export function buildPullLatestPrompt({
  branch,
  target,
  rebase,
  dirty = false,
}: {
  branch: string;
  target: string;
  rebase: boolean;
  dirty?: boolean;
}): string {
  const strategy = rebase
    ? `Rebase \`${branch}\` onto \`${target}\` (honoring \`pull.rebase\`).`
    : `Merge \`${target}\` into \`${branch}\` (honoring \`pull.rebase\` being off).`;
  const dirtyNote = dirty ? " Preserve all uncommitted, staged and untracked work (stash and pop cleanly if needed)." : "";
  return `Pull the latest commits from \`${target}\` into \`${branch}\`. ${strategy}${dirtyNote} Resolve any conflicts while keeping both sides' work. Do not discard changes, force push, push, merge a pull request, or open a new pull request.`;
}

/**
 * Build a GitHub compare URL from a Git `remote_url`, base branch, and head branch
 * for "Create PR manually" (PRO-253).
 */
export function githubCompareUrl(remoteUrl: string | null | undefined, base: string | null | undefined, branch: string | null | undefined): string | null {
  if (!remoteUrl?.trim() || !branch?.trim()) return null;
  const parsed = parseGitRemoteRepo(remoteUrl.trim());
  if (!parsed) return null;
  const encBranch = encodeURIComponent(branch.trim()).replace(/%2F/gi, "/");
  if (base?.trim()) {
    const encBase = encodeURIComponent(base.trim()).replace(/%2F/gi, "/");
    return `https://${parsed.host}/${parsed.owner}/${parsed.repo}/compare/${encBase}...${encBranch}?expand=1`;
  }
  return `https://${parsed.host}/${parsed.owner}/${parsed.repo}/compare/${encBranch}?expand=1`;
}

/**
 * GitLab's new merge request page for `branch`, from a Git `remote_url`, for
 * "Create MR manually". A GitLab project can sit in nested groups, so the
 * whole path is kept.
 */
export function gitlabNewMergeRequestUrl(remoteUrl: string | null | undefined, branch: string | null | undefined): string | null {
  if (!remoteUrl?.trim() || !branch?.trim()) return null;
  const parsed = parseGitRemotePath(remoteUrl.trim());
  if (!parsed) return null;
  const encBranch = encodeURIComponent(branch.trim()).replace(/%2F/gi, "/");
  return `https://${parsed.host}/${parsed.path}/-/merge_requests/new?merge_request[source_branch]=${encBranch}`;
}

/** Parse HTTPS or SSH Git remote URLs into `{ host, path }`, the path being two segments or more. */
function parseGitRemotePath(raw: string): { host: string; path: string } | null {
  const cleaned = raw.trim().replace(/\/+$/, "");
  if (/^(https?|ssh):\/\//i.test(cleaned)) {
    try {
      const url = new URL(cleaned);
      const segments = url.pathname.replace(/^\/+/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
      if (segments.length < 2) return null;
      return { host: url.host, path: segments.join("/") };
    } catch {
      return null;
    }
  }
  const scp = /^[^@\s]+@([^:\s]+):([^\s]+?)(?:\.git)?$/i.exec(cleaned);
  if (scp) {
    const segments = scp[2].split("/").filter(Boolean);
    return segments.length >= 2 ? { host: scp[1], path: segments.join("/") } : null;
  }
  return null;
}

/** Parse HTTPS or SSH Git remote URLs into `{ host, owner, repo }`. */
export function parseGitRemoteRepo(raw: string): { host: string; owner: string; repo: string } | null {
  const cleaned = raw.trim().replace(/\/+$/, "");
  // HTTPS / HTTP / ssh:// URL
  if (/^(https?|ssh):\/\//i.test(cleaned)) {
    try {
      const url = new URL(cleaned);
      const segments = url.pathname.replace(/^\/+/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
      if (segments.length !== 2) return null;
      return { host: url.host, owner: segments[0], repo: segments[1] };
    } catch {
      return null;
    }
  }
  // scp-like SSH: git@github.com:owner/repo.git
  const scp = /^[^@\s]+@([^:\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(cleaned);
  if (scp) {
    return { host: scp[1], owner: scp[2], repo: scp[3] };
  }
  return null;
}
