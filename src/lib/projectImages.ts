import { api } from "@/lib/api";

/** Where a project page's own pictures come from: the page's path in the project, and how one of the project's pictures is read. */
export interface ProjectImages {
  /** The page, from the project's root, with forward slashes. */
  page: string;
  /** A `data:image/…` address, or null when the project has no such picture. */
  load: (path: string) => Promise<string | null>;
}

/**
 * The path from the project's root that a page's picture names, or null for anything else: a website, an address with a
 * scheme or a drive, or a path that leaves the project. A leading "/" is the project's root, as it is on GitHub.
 */
export function projectImagePath(src: string, page: string): string | null {
  const bare = src.trim().replace(/[?#].*$/, "");
  let path: string;
  try {
    path = decodeURIComponent(bare);
  } catch {
    return null;
  }
  // A colon is a scheme, a drive or a stream of a file; a backslash or two slashes can name another computer.
  if (!path || /[:\\\0]/.test(path) || path.startsWith("//")) return null;
  const parts = path.startsWith("/") ? [] : page.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.length ? parts.join("/") : null;
}

/** A page's pictures from a checkout on this computer, or from one of its revisions. The reader refuses any path, or link, that leaves `root`. */
export function localProjectImages(root: string, page: string, tree: string | null = null): ProjectImages {
  return {
    page: page.replace(/\\/g, "/"),
    load: async (path) => {
      const image = await api.diffMediaContent(root, path, tree);
      return image?.mime.startsWith("image/") ? `data:${image.mime};base64,${image.data}` : null;
    },
  };
}
