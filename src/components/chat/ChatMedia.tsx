import { PrivacyImage } from "@/components/ui/privacy-image";
import { useEffect, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { fs } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { showError } from "@/lib/errorToasts";
import { fileName } from "@/lib/paths";
import { chatMediaKind, isSafeWorkspaceMediaPath, type ChatMediaKind } from "@/lib/chatMedia";
import { inspectChatFile, isBlockedExternalPath, type ChatLinkContext } from "@/lib/chatLinks";
import { openFile, openPanelImage } from "@/lib/editors";
import { revealInFileManager } from "@/lib/platform";
import { useFileSource } from "@/lib/workspaceFiles";
import { OpenInContextSubmenu } from "@/components/external/OpenInButton";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/menu";

/** An SVG larger than this is left as its link. */
const SVG_MOST = 2 * 1024 * 1024;

/**
 * The pictures, videos and sounds a message names, drawn under it, so a file
 * an agent made is seen where it says so rather than behind a link. A path
 * that names nothing readable draws nothing.
 */
export function ChatMedia({ paths, context }: { paths: string[]; context: ChatLinkContext }) {
  if (!paths.length) return null;
  return (
    <div className="mt-2 flex flex-col items-start gap-2 empty:hidden" data-testid="chat-media">
      {paths.map((path) => <MediaItem key={path} path={path} context={context} />)}
    </div>
  );
}

function MediaItem({ path, context }: { path: string; context: ChatLinkContext }) {
  const [shown, setShown] = useState<{ kind: ChatMediaKind; src: string; root?: string; rel?: string; fullPath?: string } | null>(null);
  const base = context.basePath ?? context.cwd;
  const { sessionId, cwd, fileSourceKey, fileRoot } = context;
  const remoteSource = useFileSource(fileSourceKey, fileRoot ?? base);

  useEffect(() => {
    let cancelled = false;
    let token: string | undefined;
    let releaseRemote: (() => void) | undefined;
    setShown(null);
    if (path.startsWith("data:image/")) {
      setShown({ kind: "image", src: path });
      return;
    }
    const kind = chatMediaKind(path);
    if (!kind || !base || !isSafeWorkspaceMediaPath(path, base)) return;
    if (fileSourceKey) {
      if (!remoteSource) return;
      void (async () => {
        const info = await inspectChatFile(
          { kind: "local", href: path, path },
          { sessionId, cwd, basePath: base, fileSourceKey, fileRoot },
        );
        if (info.kind !== "file" || cancelled) return;
        if (kind === "svg") {
          const file = await remoteSource.readText(info.rel);
          if (!cancelled && !file.binary && !file.truncated && file.size <= SVG_MOST) {
            setShown({ kind, src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(file.content)}`, root: info.root, rel: info.rel, fullPath: info.path });
          }
          return;
        }
        if (!remoteSource.readMedia) return;
        const media = await remoteSource.readMedia(info.rel);
        releaseRemote = media.release;
        if (cancelled) media.release();
        else setShown({ kind, src: media.url, root: info.root, rel: info.rel, fullPath: info.path });
      })().catch(() => {});
      return () => {
        cancelled = true;
        releaseRemote?.();
      };
    }
    void (async () => {
      const info = await fs.inspectPath(base, path);
      if (info.kind !== "file" || info.outsideWorkspace || cancelled) return;
      if (!isSafeWorkspaceMediaPath(info.path, base)) return;
      if (kind === "svg") {
        // Drawn as an image, so a script in it never runs.
        const file = await fs.readText(info.path);
        if (!cancelled && !file.binary && !file.truncated && file.size <= SVG_MOST) {
          setShown({ kind, src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(file.content)}`, root: info.root, rel: info.rel, fullPath: info.path });
        }
        return;
      }
      const media = await fs.openMedia(info.root, info.rel);
      token = media.token;
      if (cancelled) void fs.closeMedia(media.token).catch(() => {});
      else setShown({ kind, src: media.url, root: info.root, rel: info.rel, fullPath: info.path });
    })().catch(() => {});
    return () => {
      cancelled = true;
      if (token) void fs.closeMedia(token).catch(() => {});
    };
  }, [base, path, sessionId, cwd, fileSourceKey, fileRoot, remoteSource]);

  if (!shown) return null;
  const isDataUrl = path.startsWith("data:");
  const name = isDataUrl ? "Image" : fileName(path);
  const localPath = !fileSourceKey && !isDataUrl ? shown.fullPath : undefined;
  const openInSidePanel = () => {
    if (shown.kind !== "svg" && shown.root && shown.rel) {
      openFile(sessionId, shown.root, shown.rel, undefined, fileRoot ?? cwd, fileSourceKey);
      return;
    }
    openPanelImage(sessionId, {
      src: shown.src,
      name,
      root: shown.root ?? fileRoot ?? cwd,
      rel: shown.rel ?? name,
      source: fileSourceKey,
    });
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <figure className="m-0 max-w-full" data-testid="chat-media-item">
          {shown.kind === "video" ? (
            <video src={shown.src} controls preload="metadata" className="max-h-96 max-w-full rounded-lg bg-black hairline" />
          ) : shown.kind === "audio" ? (
            <audio src={shown.src} controls preload="metadata" className="max-w-full" />
          ) : (
            <button type="button" onClick={openInSidePanel} aria-label={`View ${name}`} className="block max-w-full cursor-pointer rounded-lg">
              <PrivacyImage src={shown.src} alt={name} className="max-h-96 max-w-full rounded-lg object-contain hairline" />
            </button>
          )}
          <figcaption className="mt-1 truncate text-support text-faint" title={isDataUrl ? undefined : path}>
            {shown.kind === "video" || shown.kind === "audio" ? (
              <button
                type="button"
                onClick={openInSidePanel}
                aria-label={`Open ${name} in right panel`}
                className="max-w-full truncate text-left transition-colors hover:text-foreground hover:underline"
              >
                {name}
              </button>
            ) : name}
          </figcaption>
        </figure>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={openInSidePanel}>Open in right panel</ContextMenuItem>
        {localPath && (
          <>
            {!isBlockedExternalPath(localPath) && (
              <>
                <OpenInContextSubmenu path={localPath} label="Open in" />
                <ContextMenuItem onSelect={() => void fs.openPath(localPath).catch((e) => showError(`Couldn’t open ${name}`, e))}>
                  Open with default application
                </ContextMenuItem>
              </>
            )}
            <ContextMenuItem onSelect={() => void revealItemInDir(localPath).catch((e) => showError(`Couldn’t reveal ${name}`, e))}>
              {revealInFileManager}
            </ContextMenuItem>
          </>
        )}
        {!isDataUrl && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => void copyText(localPath ?? shown.fullPath ?? path).catch((e) => showError("Couldn’t copy path", e))}>
              Copy path
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
