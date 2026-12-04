import type { ProjectForge } from "./api";

/**
 * What the panel calls a project's forge and its pull requests: GitHub's pull
 * requests, or GitLab's merge requests. A project whose forge is not known yet
 * reads as GitHub, as the panel always has.
 */
export function isGitlab(forge: ProjectForge | null | undefined): boolean {
  return forge === "gitlab" || forge === "gitlabUnavailable";
}

/** "GitHub" or "GitLab". */
export function forgeName(forge: ProjectForge | null | undefined): string {
  return isGitlab(forge) ? "GitLab" : "GitHub";
}

/** "pull request" or "merge request", in lower case for the middle of a sentence. */
export function prNoun(forge: ProjectForge | null | undefined): string {
  return isGitlab(forge) ? "merge request" : "pull request";
}

/** "Pull request" or "Merge request", to start a sentence or a label. */
export function prNounTitle(forge: ProjectForge | null | undefined): string {
  const noun = prNoun(forge);
  return noun[0]!.toUpperCase() + noun.slice(1);
}

/** "PR" or "MR". */
export function prShort(forge: ProjectForge | null | undefined): string {
  return isGitlab(forge) ? "MR" : "PR";
}

/** A GitLab merge request's web address: `<project path>/-/merge_requests/<number>`. */
export function isMergeRequestUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return /^\/[^?#]+\/-\/merge_requests\/[1-9]\d*\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** The forge a pull request's own address names, for a view that has no project check: GitLab for a merge request, else unknown. */
export function forgeOfPrUrl(url: string | null | undefined): ProjectForge | undefined {
  return isMergeRequestUrl(url) ? "gitlab" : undefined;
}
