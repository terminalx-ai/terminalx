import { systemPathFor } from "@mobile/auth/native-intent";
import { isShareIntentUrl, parseShareIntentUrl } from "@mobile/share/parse-share-intent";

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  try {
    const resolved = systemPathFor(path);
    if (resolved === null) return null;
    if (isShareIntentUrl(resolved)) {
      const parsed = parseShareIntentUrl(resolved);
      if (parsed.ok) {
        return `/share?rawUrl=${encodeURIComponent(resolved)}`;
      }
      return `/share?error=${encodeURIComponent(parsed.message)}`;
    }
    return resolved;
  } catch {
    return path;
  }
}
