import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getPrefs, setPrefs, subscribePrefs, type PromptSnippet } from "@/lib/prefs";

/**
 * Local prompt snippets (PRO-238).
 *
 * Persisted under `$TERMINALX_HOME/snippets` via Rust commands and mirrored
 * with `prefs.promptSnippets` so existing `/` completion, Settings › General
 * › Prompt snippets, and non-Tauri tests stay completely synchronized.
 */

export const MAX_SNIPPET_BODY_CHARS = 10_000;

export interface Snippet {
  id: string;
  name: string;
  keyword: string;
  body: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SaveSnippetInput {
  id?: string;
  name: string;
  keyword: string;
  body: string;
}

interface RustSnippetRecord {
  id: string;
  name: string;
  keyword: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/** Normalize a snippet keyword (`;review` or `Review PR` -> `review-pr`). */
export function snippetKeyword(raw: string): string {
  return raw
    .trim()
    .replace(/^[;/]+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** Suggested keyword from the prompt's first few words. */
export function suggestedSnippetKeyword(prompt: string): string {
  return snippetKeyword(prompt.split(/\s+/).slice(0, 4).join(" ")) || "snippet";
}

/** Suggested human-readable display name from the prompt's first line. */
export function suggestedSnippetName(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "";
  const words = firstLine.split(/\s+/).slice(0, 5).join(" ");
  return words.length > 48 ? `${words.slice(0, 47)}…` : words;
}

function fromPref(item: PromptSnippet): Snippet {
  const keyword = snippetKeyword(item.keyword ?? item.name);
  return {
    id: item.id,
    name: item.title?.trim() || item.name,
    keyword: keyword || snippetKeyword(item.id) || "snippet",
    body: item.text,
  };
}

function toPref(item: Snippet): PromptSnippet {
  return {
    id: item.id,
    name: item.keyword,
    ...(item.name && item.name !== item.keyword ? { title: item.name } : {}),
    text: item.body,
  };
}

function sortSnippets(list: Snippet[]): Snippet[] {
  return [...list].sort((a, b) =>
    a.keyword.localeCompare(b.keyword) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
  );
}

let diskSnippets: Snippet[] | null = null;
let loadedFromDisk = false;
let loadingPromise: Promise<Snippet[]> | null = null;
let cachedPrefSource: PromptSnippet[] | null = null;
let cachedDiskSource: Snippet[] | null = null;
let cachedSnapshot: Snippet[] = [];
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function mergeSnippets(prefList: PromptSnippet[], diskList: Snippet[] | null): Snippet[] {
  if (!diskList) return prefList.map(fromPref);
  const byId = new Map<string, Snippet>();
  const byKeyword = new Map<string, string>();
  for (const item of diskList) {
    byId.set(item.id, item);
    byKeyword.set(item.keyword, item.id);
  }
  for (const raw of prefList) {
    const converted = fromPref(raw);
    if (!byId.has(converted.id) && !byKeyword.has(converted.keyword)) {
      byId.set(converted.id, converted);
      byKeyword.set(converted.keyword, converted.id);
    }
  }
  return sortSnippets([...byId.values()]);
}

const EMPTY_PREF_SNIPPETS: PromptSnippet[] = [];

export function getSnippets(): Snippet[] {
  const prefList = getPrefs()?.promptSnippets ?? EMPTY_PREF_SNIPPETS;
  if (prefList !== cachedPrefSource || diskSnippets !== cachedDiskSource) {
    cachedPrefSource = prefList;
    cachedDiskSource = diskSnippets;
    cachedSnapshot = mergeSnippets(prefList, diskSnippets);
  }
  return cachedSnapshot;
}

export function subscribeSnippets(listener: () => void): () => void {
  listeners.add(listener);
  const unsubPrefs = typeof subscribePrefs === "function"
    ? subscribePrefs(() => {
        // Recompute snapshot when prefs.promptSnippets changes directly (e.g. tests or Settings).
        cachedPrefSource = null;
        listener();
      })
    : () => {};
  return () => {
    listeners.delete(listener);
    unsubPrefs();
  };
}

/** Load snippets from `$TERMINALX_HOME/snippets`. Safe outside Tauri (falls back to prefs). */
export function loadSnippets(force = false): Promise<Snippet[]> {
  if (loadedFromDisk && !force) return Promise.resolve(getSnippets());
  if (loadingPromise && !force) return loadingPromise;
  loadingPromise = Promise.resolve()
    .then(() => invoke<RustSnippetRecord[]>("list_snippets"))
    .then((records) => {
      if (!Array.isArray(records)) {
        loadedFromDisk = true;
        return getSnippets();
      }
      diskSnippets = records.map((record) => ({
        id: record.id,
        name: record.name,
        keyword: record.keyword,
        body: record.body,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }));
      loadedFromDisk = true;
      // Migrate any legacy localStorage snippets into the disk store on first load.
      const diskKeywords = new Set(diskSnippets.map((item) => item.keyword));
      const diskIds = new Set(diskSnippets.map((item) => item.id));
      const legacy = (getPrefs()?.promptSnippets ?? []).map(fromPref).filter((item) => !diskIds.has(item.id) && !diskKeywords.has(item.keyword));
      for (const item of legacy) {
        void Promise.resolve()
          .then(() => invoke<RustSnippetRecord>("save_snippet", {
            snippet: { id: item.id, name: item.name, keyword: item.keyword, body: item.body },
          }))
          .catch(() => {});
      }
      if (diskSnippets.length > 0 || legacy.length > 0) {
        const merged = mergeSnippets(getPrefs()?.promptSnippets ?? [], diskSnippets);
        setPrefs({ promptSnippets: merged.map(toPref) });
      }
      cachedDiskSource = null;
      notify();
      return getSnippets();
    })
    .catch(() => {
      loadedFromDisk = true;
      return getSnippets();
    })
    .finally(() => {
      loadingPromise = null;
    });
  return loadingPromise;
}

/** Save (create or update) a snippet under `$TERMINALX_HOME/snippets` and prefs. */
export async function saveSnippet(input: SaveSnippetInput): Promise<Snippet> {
  const keyword = snippetKeyword(input.keyword || input.name);
  if (!keyword) throw new Error("Give the snippet a keyword.");
  const body = input.body.trim();
  if (!body) throw new Error("Snippet prompt cannot be empty.");
  if (body.length > MAX_SNIPPET_BODY_CHARS) {
    throw new Error(`Snippet prompt cannot exceed ${MAX_SNIPPET_BODY_CHARS.toLocaleString("en-US")} characters.`);
  }
  const name = input.name.trim() || keyword;

  const current = getSnippets();
  const taken = current.find((item) => item.keyword === keyword && item.id !== input.id);
  const optimisticId = input.id ?? taken?.id ?? crypto.randomUUID();
  let saved: Snippet = { id: optimisticId, name, keyword, body };

  const apply = (record: Snippet) => {
    const latest = getSnippets();
    const others = latest.filter((item) => item.id !== record.id && item.id !== optimisticId && item.id !== input.id && item.keyword !== record.keyword);
    const next = [...others, record];
    if (diskSnippets !== null) diskSnippets = sortSnippets(next);
    setPrefs({ promptSnippets: next.map(toPref) });
    cachedDiskSource = null;
    notify();
  };

  // Update synchronously so UI and synchronous callers see the saved snippet at once.
  apply(saved);

  try {
    const record = await invoke<RustSnippetRecord>("save_snippet", {
      snippet: { id: input.id ?? taken?.id, name, keyword, body },
    });
    if (record && typeof record.id === "string") {
      saved = {
        id: record.id,
        name: record.name,
        keyword: record.keyword,
        body: record.body,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
      apply(saved);
    }
  } catch {
    // Outside Tauri (tests/browser), prefs store already holds the saved snippet.
  }

  return saved;
}

/** Delete a snippet by id from `$TERMINALX_HOME/snippets` and prefs. */
export async function deleteSnippet(id: string): Promise<void> {
  const next = getSnippets().filter((item) => item.id !== id);
  if (diskSnippets !== null) diskSnippets = next;
  setPrefs({ promptSnippets: next.map(toPref) });
  cachedDiskSource = null;
  notify();
  try {
    await invoke("delete_snippet", { id });
  } catch {
    // Outside Tauri (tests/browser), prefs store is already updated.
  }
}

/** Filter snippets by query against keyword, name, and body. */
export function matchSnippets(snippets: readonly Snippet[], rawQuery: string): Snippet[] {
  const query = rawQuery.trim().replace(/^[;/]+/, "").toLowerCase();
  if (!query) return [...snippets];
  return snippets.filter(
    (snippet) =>
      snippet.keyword.toLowerCase().includes(query) ||
      snippet.name.toLowerCase().includes(query) ||
      snippet.body.toLowerCase().includes(query),
  );
}

/** Reset cached disk state (for tests). */
export function resetSnippetsCache(): void {
  diskSnippets = null;
  loadedFromDisk = false;
  loadingPromise = null;
  cachedPrefSource = null;
  cachedDiskSource = null;
  cachedSnapshot = [];
  notify();
}

export function useSnippets(): Snippet[] {
  return useSyncExternalStore(subscribeSnippets, getSnippets, getSnippets);
}
