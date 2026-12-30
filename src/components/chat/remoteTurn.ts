import type { FileRef } from "@/types/events";
import type { Turn } from "@/lib/transcript";

/** A URL the web view can load directly without invoking local `convertFileSrc` on a remote VM path. */
function isLoadableMediaUrl(url: string): boolean {
  return url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("http") || url.startsWith("asset:");
}

function sanitizeRemoteMessage<T extends { images?: { url: string; name?: string }[]; files?: FileRef[] }>(msg: T): T {
  const hasRemoteImage = msg.images?.some((im) => !isLoadableMediaUrl(im.url)) ?? false;
  const hasRemoteFilePath = msg.files?.some((f) => Boolean(f.path)) ?? false;
  if (!hasRemoteImage && !hasRemoteFilePath) return msg;
  return {
    ...msg,
    ...(hasRemoteImage && msg.images ? { images: msg.images.filter((im) => isLoadableMediaUrl(im.url)) } : {}),
    ...(hasRemoteFilePath && msg.files ? { files: msg.files.map(({ path: _path, ...rest }) => ({ ...rest, path: "" })) } : {}),
  };
}

// Transcript snapshots reuse immutable Turn objects; cache sanitized turns so
// memoized TurnBlocks keep referential identity across streaming frames.
const sanitizedTurnCache = new WeakMap<Turn, Turn>();

/** A remote session's turn as this computer may draw it: without files and images it could only read by the runtime's paths. */
export function sanitizeRemoteTurn(turn: Turn): Turn {
  const cached = sanitizedTurnCache.get(turn);
  if (cached) return cached;
  const nextPrompt = turn.prompt ? sanitizeRemoteMessage(turn.prompt) : turn.prompt;
  let workChanged = false;
  const nextWork = turn.work.map((item) => {
    if (item.kind !== "queued" && item.kind !== "message") return item;
    const cleaned = sanitizeRemoteMessage(item);
    if (cleaned !== item) workChanged = true;
    return cleaned;
  });
  const result = nextPrompt === turn.prompt && !workChanged
    ? turn
    : { ...turn, prompt: nextPrompt, ...(workChanged ? { work: nextWork } : {}) };
  sanitizedTurnCache.set(turn, result);
  return result;
}
