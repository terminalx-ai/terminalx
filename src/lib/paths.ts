/** A path with the home directory folded to ~ and a leading cwd dropped, on POSIX and Windows. */
export function shortPath(p: string, cwd?: string): string {
  if (!p) return "";
  let s = p;
  if (cwd) {
    const root = trimTrailingSeparators(cwd);
    if (s.length > root.length && s.startsWith(root) && /[\\/]/.test(s[root.length])) s = s.slice(root.length + 1);
  }
  const m = s.match(/^\/Users\/[^/]+|^\/home\/[^/]+|^[A-Za-z]:[\\/]Users[\\/][^\\/]+/);
  if (m) s = "~" + s.slice(m[0].length);
  return s;
}

/** True for a POSIX path (/x), a drive path (C:\x or C:/x) or a UNC path (\\server\share). */
export function isAbsolute(p: string | null | undefined): boolean {
  return !!p && (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}

/** The path without trailing / or \ separators, keeping a bare root such as / or C:\. */
export function trimTrailingSeparators(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  if (!trimmed) return p ? p[0] : p;
  if (/^[A-Za-z]:$/.test(trimmed) && trimmed.length < p.length) return p.slice(0, 3);
  return trimmed;
}

/** A drive path (C:\x or C:/x) or a UNC path: Windows reads both separators there, and capitals make no difference. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(p) || p.startsWith("\\\\");
}

/** Whether `path` is the folder `dir` or lies in it, on POSIX and Windows. The root `/` holds only itself here. */
export function isInFolder(dir: string, path: string): boolean {
  const plain = (p: string) => (isWindowsPath(p) ? p.replace(/\\/g, "/").toLowerCase() : p).replace(/\/+$/, "") || p;
  const [folder, inside] = [plain(dir), plain(path)];
  return !!folder && (inside === folder || (folder !== "/" && inside.startsWith(`${folder}/`)));
}

/** The last part of a path split on / or \, ignoring trailing separators; a root or bare name stays as it is. */
export function basename(p: string): string {
  const trimmed = trimTrailingSeparators(p);
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

/** The part after the last / or \ (empty for a path that ends in a separator). */
export function fileName(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i >= 0 ? p.slice(i + 1) : p;
}

export function dirName(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i >= 0 ? p.slice(0, i) : "";
}

export function extOf(p: string): string {
  const name = fileName(p);
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

const LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  rs: "rust",
  py: "python",
  rb: "ruby",
  go: "go",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  css: "css",
  scss: "scss",
  html: "html",
  md: "markdown",
  mdx: "mdx",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  sql: "sql",
  xml: "xml",
  svg: "xml",
  dockerfile: "docker",
};

export function langOf(p: string): string {
  const e = extOf(p);
  if (LANG[e]) return LANG[e];
  if (fileName(p).toLowerCase() === "dockerfile") return "docker";
  return "text";
}
