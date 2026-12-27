import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@/lib/api";
import { getDraft, setDraft } from "@/lib/drafts";

export type LocalArtifactKind = "html" | "image" | "video" | "pdf" | "markdown" | "text" | "excalidraw";

export interface LocalArtifactVersion {
  version: number;
  filename: string;
  path: string;
  sizeBytes: number;
  contentType: string;
  createdAt: string;
  sourceTabId?: string | null;
  sourceTabTitle?: string | null;
  originalPath?: string | null;
}

export interface LocalArtifactRecord {
  id: string;
  slug: string;
  title: string;
  sessionId: string;
  kind: LocalArtifactKind;
  contentType: string;
  latestVersion: number;
  updatedAt: string;
  sourceTabId?: string | null;
  sourceTabTitle?: string | null;
  versions: LocalArtifactVersion[];
}

export interface LocalArtifactContent {
  slug: string;
  title: string;
  version: number;
  kind: LocalArtifactKind;
  contentType: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
  text?: string | null;
  dataBase64?: string | null;
}

/**
 * Sandboxed iframe attribute for local artifact previews and full-size viewer (PRO-245).
 * Strictly `allow-scripts` with NO `allow-same-origin` so pages have an opaque
 * origin and zero access to the app window, Tauri IPC, or storage.
 */
export const ARTIFACT_SANDBOX = "allow-scripts" as const;

export const ACCEPTED_ARTIFACT_EXTENSIONS = [
  ".html",
  ".htm",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".mp4",
  ".m4v",
  ".mov",
  ".webm",
  ".pdf",
  ".md",
  ".txt",
  ".excalidraw",
] as const;

export const localArtifactsApi = {
  list: (sessionId: string) =>
    invoke<LocalArtifactRecord[]>("local_artifacts_list", { sessionId }),
  content: (sessionId: string, slug: string, version?: number | null) =>
    invoke<LocalArtifactContent>("local_artifact_content", {
      sessionId,
      slug,
      version: version ?? null,
    }),
  publishFile: (
    sessionId: string,
    path: string,
    opts?: { title?: string; sourceTabId?: string | null; sourceTabTitle?: string | null },
  ) =>
    invoke<LocalArtifactRecord>("local_artifact_publish_file", {
      sessionId,
      path,
      title: opts?.title ?? null,
      sourceTabId: opts?.sourceTabId ?? null,
      sourceTabTitle: opts?.sourceTabTitle ?? null,
    }),
  publishBytes: (
    sessionId: string,
    filename: string,
    dataBase64: string,
    opts?: { title?: string; sourceTabId?: string | null; sourceTabTitle?: string | null },
  ) =>
    invoke<LocalArtifactRecord>("local_artifact_publish_bytes", {
      sessionId,
      filename,
      dataBase64,
      title: opts?.title ?? null,
      sourceTabId: opts?.sourceTabId ?? null,
      sourceTabTitle: opts?.sourceTabTitle ?? null,
    }),
  delete: (sessionId: string, slug: string) =>
    invoke<boolean>("local_artifact_delete", { sessionId, slug }),
  openInBrowser: (sessionId: string, slug: string, version?: number | null) =>
    invoke<void>("local_artifact_open_in_browser", {
      sessionId,
      slug,
      version: version ?? null,
    }),
  revealFile: (sessionId: string, slug: string, version?: number | null) =>
    invoke<void>("local_artifact_reveal_file", {
      sessionId,
      slug,
      version: version ?? null,
    }),
};

/**
 * Strict inner CSP for local HTML artifacts: blocks all network/localhost
 * fetches, images, WebSockets, media, frames, and form posts while allowing
 * self-contained inline scripts/styles/data-URI images inside the opaque iframe.
 */
const ARTIFACT_INNER_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; media-src \'none\'; frame-src \'none\'; object-src \'none\'; form-action \'none\'; base-uri \'none\';">' +
  '<meta name="referrer" content="no-referrer">';

/** Wrap HTML for sandboxed iframe rendering with strict inner CSP and no-referrer metadata. */
export function buildSandboxedHtml(html: string): string {
  const trimmed = html.trimStart();
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    if (/<head[^>]*>/i.test(trimmed)) {
      return trimmed.replace(/<head([^>]*)>/i, `<head$1>${ARTIFACT_INNER_META}`);
    }
    if (/<html[^>]*>/i.test(trimmed)) {
      return trimmed.replace(/<html([^>]*)>/i, `<html$1><head>${ARTIFACT_INNER_META}</head>`);
    }
    return `<!doctype html><html><head>${ARTIFACT_INNER_META}</head>${trimmed}</html>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${ARTIFACT_INNER_META}</head><body>${html}</body></html>`;
}

/** Build a `data:` URI for binary images, SVG, or PDFs. */
export function artifactDataUrl(content: LocalArtifactContent): string | null {
  if (content.dataBase64) {
    return `data:${content.contentType};base64,${content.dataBase64}`;
  }
  if (content.contentType === "image/svg+xml" && content.text) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content.text)}`;
  }
  return null;
}

/** Format an ISO timestamp as concise relative time for artifact cards. */
export function formatArtifactTime(iso: string, now = Date.now()): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 45) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function formatArtifactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Insert an `@<path>` reference for an artifact into the active chat tab's composer draft. */
export function addArtifactToChat(tabId: string, path: string): void {
  const current = getDraft(tabId);
  const sep = current && !/\s$/.test(current) ? " " : "";
  setDraft(tabId, `${current}${sep}@${path} `);
}

/** Convert a dropped or picked browser `File` into base64 for `local_artifact_publish_bytes`. */
export async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Live list of a session's local artifacts, refreshing immediately on `artifacts_changed`. */
export function useLocalArtifacts(sessionId: string, active: boolean) {
  const [artifacts, setArtifacts] = useState<LocalArtifactRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    if (!sessionId) {
      setArtifacts([]);
      setError(null);
      setLoading(false);
      return;
    }
    try {
      const next = await localArtifactsApi.list(sessionId);
      if (requestSeqRef.current !== seq) return;
      setArtifacts(next);
      setError(null);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestSeqRef.current === seq) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    requestSeqRef.current += 1;
    setArtifacts([]);
    setError(null);
    if (!active || !sessionId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void reload();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [active, sessionId, reload]);

  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    const unlisten = listen<{ sessionId?: string }>("artifacts_changed", (event) => {
      if (!live) return;
      if (!event.payload?.sessionId || event.payload.sessionId === sessionId) {
        void reload();
      }
    }).catch(() => null);
    return () => {
      live = false;
      void unlisten.then((stop) => stop?.());
    };
  }, [sessionId, reload]);

  return { artifacts, loading, error, reload };
}
