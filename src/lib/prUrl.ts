import type { ProjectForge } from "./api";
import { forgeName, isGitlab } from "./forgeWords";

/**
 * Resolve where to open a pull request externally (PRO-255, design 09.22):
 * GitHub, Linear (linked issue URL when present, else GitHub), or Graphite.
 */

export type OpenPrTarget = "github" | "linear" | "graphite";

/** Convert a github.com PR URL to its Graphite review URL. */
export function graphitePrUrl(prUrl: string): string | null {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:\/.*)?$/i.exec(prUrl.trim());
  if (!match) return null;
  const [, owner, repo, number] = match;
  return `https://app.graphite.dev/github/pr/${owner}/${repo}/${number}`;
}

/** Return the URL to open for a pull request according to `openPrIn`. */
export function prExternalUrl(
  prUrl: string,
  target: OpenPrTarget = "github",
  linearIssueUrl?: string | null,
): string {
  if (target === "linear" && linearIssueUrl?.trim()) {
    return linearIssueUrl.trim();
  }
  if (target === "graphite") {
    return graphitePrUrl(prUrl) ?? prUrl;
  }
  return prUrl;
}

/** The forge names the button: "Open on GitHub", or "Open on GitLab" (Graphite reviews GitHub's pull requests only). */
export function openPrTargetLabel(target: OpenPrTarget, forge?: ProjectForge | null): string {
  switch (target) {
    case "linear":
      return "Open in Linear";
    case "graphite":
      return isGitlab(forge) ? `Open on ${forgeName(forge)}` : "Open in Graphite";
    default:
      return `Open on ${forgeName(forge)}`;
  }
}
