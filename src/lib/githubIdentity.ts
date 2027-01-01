import { useEffect, useState } from "react";
import { issues, type GithubIdentity } from "@/lib/api";
import { getDataPrivacy, PRIVACY_MESSAGE, subscribeDataPrivacy, useDataPrivacy } from "@/lib/dataPrivacy";

/**
 * The GitHub account a folder is connected to, as the header names it. The
 * backend asks GitHub itself, which takes a moment, so answers are kept here
 * per folder and every header showing the same folder shares one.
 */
const known = new Map<string, { identity: GithubIdentity; generation: number }>();
const knownRepo = new Map<string, GithubIdentity>();
let generation = 0;
const pending = new Map<string, Promise<GithubIdentity>>();
const pendingRepo = new Map<string, Promise<string | null>>();
const listeners = new Set<() => void>();
// Retain local metadata, but retire pending answers across policy transitions.
subscribeDataPrivacy(() => {
  ++generation;
  pending.clear();
});

const canon = (path: string) => path.replace(/\/+$/, "");

function notify() {
  for (const listener of listeners) listener();
}

function localRepoIdentity(repo: string | null): GithubIdentity {
  return { login: null, source: null, email: null, repo, remoteHost: repo ? "github" : null };
}

function fetchIdentity(path: string, refresh = false): Promise<GithubIdentity> {
  if (!getDataPrivacy().ready) return Promise.reject(new Error("Could not verify data privacy mode"));
  const asked = generation;
  const key = canon(path);
  const inFlight = pending.get(key);
  if (inFlight && !refresh) return inFlight;
  const cached = known.get(key);
  // Only force a backend refresh on explicit refresh or after a policy generation
  // change invalidated an earlier cached entry; cold mounts let the backend reuse
  // its warm cache and singleflight coalescing.
  const forceRefresh = refresh || (cached !== undefined && cached.generation !== generation);
  const promise = issues
    .githubIdentity(key, forceRefresh)
    .then((identity) => {
      if (asked !== generation || pending.get(key) !== promise) throw new Error(PRIVACY_MESSAGE);
      // Only a real answer is kept; anything else (a stub, a refusal) is asked again next time.
      if (identity && typeof identity === "object") {
        known.set(key, { identity, generation: asked });
        if (typeof identity.repo === "string" || identity.repo === null) {
          knownRepo.set(key, localRepoIdentity(identity.repo));
        }
        notify();
      }
      return identity;
    })
    .finally(() => {
      if (pending.get(key) === promise) pending.delete(key);
    });
  pending.set(key, promise);
  return promise;
}

function fetchRepo(path: string): Promise<string | null> {
  const key = canon(path);
  const inFlight = pendingRepo.get(key);
  if (inFlight) return inFlight;
  const promise = issues
    .githubRepo(key)
    .then((repo) => {
      // Only a real answer (`string` or `null`) is kept; `undefined` (a stub or
      // unmocked test harness) is asked again next time, matching `fetchIdentity`.
      if (typeof repo === "string" || repo === null) {
        const normalized = typeof repo === "string" && repo.length > 0 ? repo : null;
        knownRepo.set(key, localRepoIdentity(normalized));
        notify();
        return normalized;
      }
      return null;
    })
    .finally(() => {
      if (pendingRepo.get(key) === promise) pendingRepo.delete(key);
    });
  pendingRepo.set(key, promise);
  return promise;
}

/** Ask GitHub again for a folder, for a header's refresh. */
export function refreshGithubIdentity(path: string): Promise<GithubIdentity> {
  return fetchIdentity(path, true);
}

export interface UseGithubIdentityOptions {
  /** Only resolve local repository metadata (`repo`), skipping SSH and `gh` probes. */
  localOnly?: boolean;
}

/** The account for `path`, once known; `undefined` while it is being looked up, or with no path. */
export function useGithubIdentity(path: string | null, options?: UseGithubIdentityOptions): GithubIdentity | undefined {
  const key = path ? canon(path) : null;
  const localOnly = options?.localOnly === true;
  const privacy = useDataPrivacy();
  const [, bump] = useState(0);
  useEffect(() => {
    if (!key) return;
    const listener = () => bump((n) => n + 1);
    listeners.add(listener);
    if (localOnly) {
      if (!known.has(key) && !knownRepo.has(key)) {
        fetchRepo(key).catch(() => {
          /* outside a webview, or the folder is gone: the sidebar falls back to the folder glyph */
        });
      }
    } else if (privacy.ready && known.get(key)?.generation !== generation) {
      // Native identity still returns local repository/email metadata while on.
      // A restored policy must refresh its prior metadata-only answer.
      fetchIdentity(key).catch(() => {
        /* outside a webview, or the folder is gone: the header shows nothing */
      });
    }
    return () => {
      listeners.delete(listener);
    };
  }, [key, localOnly, privacy]);
  if (!key) return undefined;
  const full = known.get(key)?.identity;
  if (full) return full;
  return localOnly ? knownRepo.get(key) : undefined;
}

/** The picture GitHub serves for an account or organisation, at about `size` device pixels. */
export function githubAvatarUrl(login: string, size = 32): string {
  return `https://github.com/${encodeURIComponent(login)}.png?size=${Math.max(32, Math.ceil(size / 32) * 32)}`;
}

/** One line for the account chip's tooltip. */
export function describeGithubIdentity(identity: GithubIdentity): string {
  const parts: string[] = [];
  if (identity.login) {
    parts.push(identity.source === "ssh" ? `Pushes from this folder land on GitHub as ${identity.login} (its SSH key).` : `The GitHub CLI here is signed in as ${identity.login}.`);
  }
  if (identity.email) parts.push(`Commits are made as ${identity.email}.`);
  if (identity.repo) parts.push(`Remote: ${identity.repo}.`);
  return parts.join(" ");
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
