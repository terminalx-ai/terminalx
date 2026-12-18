import { PrivacyImage } from "@/components/ui/privacy-image";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Download, FolderOpen, Maximize2, RotateCcw, ZoomIn, ZoomOut } from "@/icons";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import { fs, type MediaFile } from "@/lib/api";
import type { FileEditorEntry } from "@/lib/editors";
import { openImageViewer } from "@/lib/imageViewer";
import { changedSince, fileErrorText, useFileSource, type FileState } from "@/lib/workspaceFiles";
import { AttachmentToolbar } from "./AttachmentToolbar";
import { FileCrumb, FileStatusBadge, useFileChange } from "./FileCrumb";

const PdfSurface = lazy(() => import("./PdfSurface"));

/** An immutable revision, shared by the before/after diff surfaces. SVG stays
 * in an image document: its scripts, links and external resources never run. */
export function MediaPreview({ data, svg, mime, name }: { data?: string; svg?: string; mime: string; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    setUrl(null);
    if (mime === "application/pdf") return;
    try {
      const content = svg ?? Uint8Array.from(atob(data ?? ""), (c) => c.charCodeAt(0));
      const next = URL.createObjectURL(new Blob([content], { type: mime }));
      setUrl(next);
      return () => URL.revokeObjectURL(next);
    } catch { setError("The media revision could not be decoded."); }
  }, [data, svg, mime]);
  if (error) return <p role="alert" className="p-3 text-xs text-destructive">Cannot preview {name}: {error}</p>;
  if (mime === "application/pdf") return <Suspense fallback={<p role="status" className="p-3 text-xs">Loading PDF viewer…</p>}><PdfSurface data={data ?? ""} name={name} /></Suspense>;
  return url ? <ImageSurface key={url} src={url} name={name} onError={() => setError("The image format is unsupported or the file is damaged.")} /> : <p role="status" className="p-3 text-xs">Loading {name}…</p>;
}

/** A media tab never mounts CodeMirror or registers a saveable buffer. */
export function MediaPane({ entry, visible }: { entry: FileEditorEntry; visible: boolean }) {
  if (entry.previewSrc) return <DirectImagePane entry={entry} visible={visible} />;
  return entry.source ? <CloudMediaPane entry={entry} visible={visible} /> : <LocalMediaPane entry={entry} visible={visible} />;
}

function DirectImagePane({ entry, visible }: { entry: FileEditorEntry; visible: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => pane.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [visible]);
  const src = entry.previewSrc!;
  return (
    <div ref={pane} tabIndex={-1} className="flex h-full min-h-0 flex-col bg-card outline-none" data-testid="direct-media">
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-hairline bg-card px-3 text-xs">
        <span className="min-w-0 truncate text-muted-foreground" title={entry.rel}>{entry.name}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label="Open fullscreen"
          title="Open fullscreen"
          onClick={() => openImageViewer([{ src, name: entry.name }])}
        >
          <Maximize2 />
        </Button>
      </div>
      {error ? (
        <div role="alert" className="space-y-2 p-4 text-sm text-muted-foreground">
          <p>Cannot preview {entry.name}.</p>
          <p>{error}</p>
        </div>
      ) : (
        <ImageSurface key={src} src={src} name={entry.name} onError={() => setError("The image format is unsupported or the file is damaged.")} />
      )}
    </div>
  );
}

function LocalMediaPane({ entry, visible }: { entry: FileEditorEntry; visible: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  const [media, setMedia] = useState<MediaFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [changed, setChanged] = useState(false);
  const abs = `${entry.root}/${entry.rel}`;
  const change = useFileChange(entry.attachment || entry.readOnly ? undefined : entry.root, entry.rel, visible, revision);

  // Match the text editor: opening a file moves keyboard close/save handling into the file pane.
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => pane.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  useEffect(() => {
    let cancelled = false;
    let token: string | undefined;
    setMedia(null);
    setError(null);
    setChanged(false);
    void fs.openMedia(entry.root, entry.rel).then((file) => {
      token = file.token;
      if (cancelled) void fs.closeMedia(token).catch(() => {});
      else setMedia(file);
    }).catch((e) => { if (!cancelled) setError(String(e)); });
    return () => {
      cancelled = true;
      if (token) void fs.closeMedia(token).catch(() => {});
    };
  }, [entry.root, entry.rel, revision]);

  useEffect(() => {
    if (!visible || !media) return;
    let cancelled = false;
    const check = async () => {
      const mtime = await fs.mtime(abs).catch(() => null);
      if (cancelled) return;
      if (mtime == null) setError("This file is missing or can no longer be read.");
      else if (mtime !== media.mtimeMs) setChanged(true);
    };
    void check();
    const timer = window.setInterval(() => void check(), 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [abs, visible, media]);

  const reload = () => { setMedia(null); setRevision((n) => n + 1); };
  const reveal = () => {
    setActionError(null);
    void revealItemInDir(abs).catch((e) => setActionError(`Could not reveal ${entry.name}: ${String(e)}`));
  };
  const openExternal = () => {
    setActionError(null);
    void fs.openPath(abs).catch((e) => setActionError(`Could not open ${entry.name} with the default application: ${String(e)}`));
  };
  return (
    <div ref={pane} tabIndex={-1} className="flex h-full min-h-0 flex-col outline-none" onKeyDownCapture={(e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); e.stopPropagation(); }
    }}>
      {entry.attachment ? <AttachmentToolbar path={entry.attachment.path} name={entry.name} sentAt={entry.attachment.sentAt} /> : (
        <div className="@container/editor-toolbar flex min-h-8 shrink-0 items-center gap-2 border-b border-hairline px-3 text-xs">
          <FileCrumb path={abs} relativePath={entry.rel} />
          <FileStatusBadge change={change} />
          <span className="ml-auto shrink-0 text-faint">Read-only</span>
          <Button variant="ghost" size="icon-xs" aria-label="Reload media" onClick={reload}><RotateCcw /></Button>
          <Button variant="ghost" size="icon-xs" aria-label="Reveal file" onClick={reveal}><FolderOpen /></Button>
        </div>
      )}
      {changed && !error && <div className="flex items-center gap-2 bg-warning/10 px-3 py-2 text-xs">
        File changed on disk. Reload to view the latest version.
        <Button variant="outline" size="xs" onClick={reload}>Reload</Button>
      </div>}
      {actionError && <p role="alert" className="px-3 py-2 text-xs text-destructive">{actionError}</p>}
      {error ? <div role="alert" className="space-y-3 p-4 text-sm text-muted-foreground">
        <p>Cannot preview {entry.name}.</p><p>{error}</p>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={reload}>Retry</Button>
          <Button variant="outline" size="sm" onClick={openExternal}>Open with default application</Button>
          <Button variant="outline" size="sm" onClick={reveal}>Reveal file</Button>
        </div>
      </div> : media ? entry.kind === "image" ? (
        <ImageSurface key={media.token} src={media.url} name={entry.name} onError={() => setError("The image format is unsupported or the file is damaged.")} />
      ) : (
        <PlaybackSurface key={media.token} src={media.url} name={entry.name} video={entry.kind === "video"} visible={visible && !changed}
          onError={() => setError("The format or codec is unsupported, the file is damaged, or it could not be loaded.")} />
      ) : <p role="status" className="p-4 text-sm text-muted-foreground">Loading {entry.name}…</p>}
    </div>
  );
}

/**
 * A cloud workspace's media file (PRO-24): read from the runtime in parts
 * into an object URL, dropped when the tab closes or the file is reloaded.
 */
function CloudMediaPane({ entry, visible }: { entry: FileEditorEntry; visible: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  const source = useFileSource(entry.source, entry.root);
  const [media, setMedia] = useState<{ url: string; state: FileState } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [changed, setChanged] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => pane.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  useEffect(() => {
    setMedia(null);
    setError(null);
    setChanged(false);
    if (!source?.readMedia) return;
    let cancelled = false;
    let release: (() => void) | undefined;
    void source.readMedia(entry.rel).then((file) => {
      if (cancelled) file.release();
      else {
        release = file.release;
        setMedia({ url: file.url, state: file.state });
      }
    }).catch((e) => { if (!cancelled) setError(fileErrorText(e)); });
    return () => {
      cancelled = true;
      release?.();
    };
  }, [source, entry.rel, revision]);

  useEffect(() => {
    if (!media || !source?.watch) return;
    return source.watch((paths) => {
      if (paths !== null && !paths.includes(entry.rel)) return;
      void source.stat(entry.rel).then((now) => {
        if (!now) setError("This file no longer exists in the workspace.");
        else if (changedSince(media.state, now)) setChanged(true);
      }).catch(() => {});
    });
  }, [media, source, entry.rel]);

  const reload = () => { setMedia(null); setRevision((n) => n + 1); };
  const download = () => {
    if (!media) return;
    const link = document.createElement("a");
    link.href = media.url;
    link.download = entry.name || entry.rel.slice(entry.rel.lastIndexOf("/") + 1) || "file";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };
  return (
    <div ref={pane} tabIndex={-1} className="flex h-full min-h-0 flex-col bg-card outline-none" data-testid="cloud-media" onKeyDownCapture={(e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); e.stopPropagation(); }
    }}>
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-hairline bg-card px-3 text-xs">
        <span className="min-w-0 truncate text-muted-foreground" title={entry.rel}>{entry.rel}</span>
        <span className="ml-auto shrink-0 text-faint">Cloud · read-only</span>
        <Button variant="ghost" size="icon-xs" aria-label="Download media" disabled={!media} onClick={download}><Download /></Button>
        <Button variant="ghost" size="icon-xs" aria-label="Reload media" onClick={reload}><RotateCcw /></Button>
      </div>
      {changed && !error && <div className="flex items-center gap-2 bg-warning/10 px-3 py-2 text-xs">
        File changed in the workspace. Reload to view the latest version.
        <Button variant="outline" size="xs" onClick={reload}>Reload</Button>
      </div>}
      {!source ? <p role="status" className="p-4 text-sm text-muted-foreground">Open the cloud workspace to view {entry.name}.</p>
        : error ? <div role="alert" className="space-y-3 p-4 text-sm text-muted-foreground">
          <p>Cannot preview {entry.name}.</p><p>{error}</p>
          <Button variant="outline" size="sm" onClick={reload}>Retry</Button>
        </div> : media ? entry.kind === "image" ? (
          <ImageSurface key={media.url} src={media.url} name={entry.name} onError={() => setError("The image format is unsupported or the file is damaged.")} />
        ) : (
          <PlaybackSurface key={media.url} src={media.url} name={entry.name} video={entry.kind === "video"} visible={visible && !changed}
            onError={() => setError("The format or codec is unsupported, the file is damaged, or it could not be loaded.")} />
        ) : <p role="status" className="p-4 text-sm text-muted-foreground">Loading {entry.name} from the workspace…</p>}
    </div>
  );
}

function ImageSurface({ src, name, onError }: { src: string; name: string; onError: () => void }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const changeZoom = (factor: number) => {
    const fit = size && image.current ? image.current.clientWidth / size.width : 1;
    setZoom((z) => Math.max(0.05, Math.min(8, (z ?? fit) * factor)));
  };
  return <>
    <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1 border-b border-hairline bg-card px-2.5 py-1 text-xs">
      <Button variant="ghost" size="xs" onClick={() => { setZoom(null); host.current?.scrollTo(0, 0); }}>Fit</Button>
      <Button variant="ghost" size="xs" onClick={() => setZoom(1)}>Actual size</Button>
      <Button variant="ghost" size="icon-xs" aria-label="Zoom out" disabled={!size} onClick={() => changeZoom(1 / 1.25)}><ZoomOut /></Button>
      <Button variant="ghost" size="icon-xs" aria-label="Zoom in" disabled={!size} onClick={() => changeZoom(1.25)}><ZoomIn /></Button>
      <span className="text-faint">{zoom === null ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
      {size && <span className="ml-auto text-faint tabular-nums">{size.width} × {size.height}</span>}
      <Button
        variant="ghost"
        size="icon-xs"
        className={size ? undefined : "ml-auto"}
        aria-label="Fullscreen preview"
        title="Open fullscreen lightbox"
        onClick={() => openImageViewer([{ src, name }])}
      >
        <Maximize2 />
      </Button>
    </div>
    <div
      ref={host}
      className="min-h-0 flex-1 overflow-auto bg-background scrollbar-thin"
      style={{
        backgroundImage: "conic-gradient(color-mix(in oklab, var(--ink-faint) 14%, transparent) 25%, transparent 0 50%, color-mix(in oklab, var(--ink-faint) 14%, transparent) 0 75%, transparent 0)",
        backgroundSize: "20px 20px",
      }}
    >
      <div className="flex min-h-full min-w-full w-max items-center justify-center" style={zoom === null ? { width: "100%", height: "100%" } : undefined}>
        <PrivacyImage ref={image} src={src} alt={name} draggable={false} onError={onError}
          onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
          style={zoom === null ? { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" } : { width: size ? size.width * zoom : undefined, maxWidth: "none", flexShrink: 0 }} />
      </div>
    </div>
  </>;
}

function PlaybackSurface({ src, name, video, visible, onError }: { src: string; name: string; video: boolean; visible: boolean; onError: () => void }) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  useEffect(() => {
    const player = ref.current;
    if (!player) return;
    // Explicit assignment allows StrictMode's setup/cleanup/setup cycle to reload.
    player.src = src;
    return () => { player.pause(); player.removeAttribute("src"); player.load(); };
  }, [src]);
  useEffect(() => {
    const pauseIfHidden = () => { if (!visible || document.hidden) ref.current?.pause(); };
    pauseIfHidden();
    document.addEventListener("visibilitychange", pauseIfHidden);
    return () => document.removeEventListener("visibilitychange", pauseIfHidden);
  }, [visible]);
  const props = { ref, controls: true, preload: "metadata", "aria-label": name, onError,
    onPlay: () => { if (!visible || document.hidden) ref.current?.pause(); } };
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-auto p-4 scrollbar-thin">
    {video ? <video {...props} playsInline className="max-h-full w-full bg-black" /> : <>
      <p className="break-all text-sm text-muted-foreground">{name}</p>
      <audio {...props} className="w-full" />
    </>}
  </div>;
}
