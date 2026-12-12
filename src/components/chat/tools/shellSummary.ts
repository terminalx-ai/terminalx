import { fileName } from "@/lib/paths";
import { shellCommandInput, SHELL_TOOL_NAMES } from "@/lib/shellCommand";
import type { ToolCall } from "@/lib/transcript";

const LEADING_CD = /^cd\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/;

const PROPER_NOUN_PREFIXES = new Set([
  "GitHub",
  "GitLab",
  "TypeScript",
  "JavaScript",
  "Rust",
  "Swift",
  "Python",
  "Docker",
  "Kubernetes",
  "Tailscale",
  "TerminalX",
  "Claude",
  "Codex",
  "Linear",
  "Vercel",
  "Homebrew",
  "Cloudflare",
  "WebKit",
  "Node",
  "React",
  "Postgres",
  "SQLite",
]);

/**
 * A shell command's first logical line (joining `\` + newline continuations)
 * with any leading `cd <dir> && ` / `cd <dir>; ` wrappers stripped, plus the
 * last directory those wrappers changed into.
 */
export function shellCommandParts(command: string): { label: string; dir: string | null } {
  const joined = command.replace(/[ \t]*\\\r?\n[ \t]*/g, " ");
  const firstLine = joined.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (!firstLine) return { label: "", dir: null };
  let rest = firstLine;
  let dir: string | null = null;
  for (let m = LEADING_CD.exec(rest); m; m = LEADING_CD.exec(rest)) {
    const raw = m[1];
    dir = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
    rest = rest.slice(m[0].length);
  }
  const label = rest.trim();
  if (!label) return { label: firstLine, dir: null };
  return { label, dir };
}

/** Strip leading `cd <dir> && ` / `cd <dir>; ` wrapper boilerplate from shell summary labels. */
export function cleanShellCommandLabel(command: string): string {
  return shellCommandParts(command).label;
}

/**
 * Format a directory path for an expanded command card prompt prefix
 * (e.g. `/Users/dev/code/org/my-repo` → `~/.../my-repo`, `/repo` → `/repo`).
 */
export function formatPromptPath(path?: string | null): string {
  const raw = path?.trim();
  if (!raw) return "";
  const homeMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(raw);
  if (homeMatch) {
    const rest = (homeMatch[1] ?? "").replace(/^\/+|\/+$/g, "");
    if (!rest) return "~";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2) return `~/.../${parts[parts.length - 1]}`;
    return `~/${parts[0]}`;
  }
  if (raw.startsWith("~/")) {
    const parts = raw.slice(2).split("/").filter(Boolean);
    if (parts.length >= 2) return `~/.../${parts[parts.length - 1]}`;
    return parts.length === 1 ? `~/${parts[0]}` : "~";
  }
  if (raw.startsWith("/")) {
    const parts = raw.split("/").filter(Boolean);
    if (parts.length >= 3) return `/.../${parts[parts.length - 1]}`;
    return raw;
  }
  return raw;
}

/**
 * Format a human-authored shell description for placement right after "Ran " / "Running "
 * (e.g. `"Check git status"` → `"check git status"`, `"View PR #215"` → `"view PR #215"`).
 */
export function formatShellDescription(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  if (!text) return "";
  const firstWordMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(text);
  if (firstWordMatch) {
    const word = firstWordMatch[1];
    // Preserve acronyms (PR, CI, SSH, API) and proper nouns (GitHub, Rust).
    if (/^[A-Z][a-z]/.test(word) && !PROPER_NOUN_PREFIXES.has(word)) {
      text = text.charAt(0).toLowerCase() + text.slice(1);
    }
  }
  if (text.length > 120) {
    return `${text.slice(0, 119).trimEnd()}…`;
  }
  return text;
}

const RAW_SHELL_TITLE_RE = /(?:^cd\s+|&&|\|\||\|[ \t]|2>&1|\/dev\/null|;\s*\S|\$\(|`|^\/bin\/|^(?:bash|sh|zsh)\s+-\w*c\b|\bawk\s+['"]|\bsed\s+['"])/;

function isRawCommandEcho(candidate: string, rawCommand: string, cleanedCommand: string): boolean {
  const norm = candidate.replace(/\s+/g, " ").trim();
  if (!norm) return true;
  const normRaw = rawCommand.replace(/\s+/g, " ").trim();
  const normClean = cleanedCommand.replace(/\s+/g, " ").trim();
  if (norm === normRaw || norm === normClean) return true;
  const prefix = norm.replace(/…$/, "").trim();
  if (prefix.length >= 8 && (normRaw.startsWith(prefix) || normClean.startsWith(prefix))) {
    return true;
  }
  return false;
}

/**
 * Priority 1: extract a structured human summary from a shell tool call
 * (`input.description`, `input.toolSummary`, `input.summary`, `input.title`, or a non-raw `call.title`).
 */
export function extractShellDescription(call: ToolCall, rawCommand = ""): string | null {
  const input = call.input && typeof call.input === "object" ? (call.input as Record<string, unknown>) : {};
  const cleaned = cleanShellCommandLabel(rawCommand);

  for (const key of ["description", "toolSummary", "summary", "title"] as const) {
    const value = input[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (isRawCommandEcho(trimmed, rawCommand, cleaned)) continue;
    const formatted = formatShellDescription(trimmed);
    if (formatted) return formatted;
  }

  if (typeof call.title === "string") {
    const title = call.title.trim();
    if (title) {
      const lowerTitle = title.toLowerCase();
      const lowerName = call.name.toLowerCase();
      const isSyntheticPrefix =
        lowerTitle === lowerName ||
        lowerTitle.startsWith(`${lowerName} `) ||
        [...SHELL_TOOL_NAMES].some((n) => lowerTitle === n.toLowerCase() || lowerTitle.startsWith(`${n.toLowerCase()} `));
      if (!isSyntheticPrefix && !isRawCommandEcho(title, rawCommand, cleaned) && !RAW_SHELL_TITLE_RE.test(title)) {
        const formatted = formatShellDescription(title);
        if (formatted) return formatted;
      }
    }
  }

  return null;
}

function unwrapShellInvocation(command: string): string {
  let current = command.trim();
  for (let i = 0; i < 3; i++) {
    const match = /^(?:\/(?:usr\/)?bin\/)?(?:env\s+)?(?:bash|zsh|sh)\s+(?:-[a-zA-Z]*c)\s+([\s\S]+)$/.exec(current);
    if (!match) break;
    const body = match[1].trim();
    if ((body.startsWith("'") && body.endsWith("'")) || (body.startsWith('"') && body.endsWith('"'))) {
      const quote = body[0];
      current = body.slice(1, -1).replace(quote === '"' ? /\\"/g : /'\\''/g, quote).trim();
    } else {
      current = body;
    }
  }
  return current;
}

/** Split a shell string on top-level `&&`, `||`, `;`, or newlines while respecting quotes and grouping. */
function splitCommandChain(command: string): string[] {
  const segments: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;

  const push = () => {
    const s = buf.trim();
    if (s) segments.push(s);
    buf = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (inSingle) {
      buf += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === "\\" && next !== undefined) {
        buf += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "\\" && next !== undefined) {
      buf += ch + next;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      buf += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      buf += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      buf += ch;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      buf += ch;
      continue;
    }

    if (parenDepth === 0 && braceDepth === 0) {
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        push();
        i++;
        continue;
      }
      if (ch === ";" || ch === "\n") {
        push();
        continue;
      }
    }
    buf += ch;
  }
  push();
  return segments;
}

/** Split a single command segment on top-level pipes `|` (not `||`). */
function splitPipeline(segment: string): string[] {
  const stages: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (inSingle) {
      buf += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === "\\" && next !== undefined) {
        buf += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      buf += ch + next;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "|" && next !== "|" && parenDepth === 0 && braceDepth === 0) {
      const s = buf.trim();
      if (s) stages.push(s);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) stages.push(tail);
  return stages;
}

/** Tokenize a single pipeline stage into unquoted words, stripping redirections. */
function tokenizeStage(stage: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  const push = () => {
    if (hasToken) {
      tokens.push(cur);
      cur = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    const next = stage[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        cur += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      cur += next;
      hasToken = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  push();

  // Strip redirections like `2>/dev/null`, `2>&1`, `>`, `>>`, `<` and their target word.
  const cleaned: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^(?:\d+)?(?:>>?|<<?|<&|>&)\S+$/.test(tok)) continue;
    if (/^(?:\d+)?(?:>>?|<<?)$/.test(tok)) {
      i++;
      continue;
    }
    if (tok === "&") continue;
    cleaned.push(tok);
  }
  return cleaned;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPER_BINS = new Set(["sudo", "env", "command", "nohup", "time", "nice", "rtk"]);

function stripLeadingWrappers(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (ENV_ASSIGN_RE.test(tok)) {
      i++;
      continue;
    }
    const base = fileName(tok);
    if (WRAPPER_BINS.has(base)) {
      i++;
      while (i < tokens.length && (tokens[i].startsWith("-") || ENV_ASSIGN_RE.test(tokens[i]))) {
        i++;
      }
      continue;
    }
    if (base === "timeout" && i + 1 < tokens.length) {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) i++;
      if (i < tokens.length && /^\d/.test(tokens[i])) i++;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function isCleanTargetPath(arg: string): boolean {
  if (!arg || arg === "." || arg === ".." || arg === "-" || arg === "/dev/null") return false;
  if (arg.startsWith("-")) return false;
  if (/[*?${}()[\]|;&<>`'"\\]/.test(arg)) return false;
  if (arg.includes("://")) return false;
  return arg.length <= 60;
}

function shortCleanDir(arg: string): string {
  const cleaned = arg.replace(/^\.\//, "");
  if (cleaned.startsWith("/")) {
    const base = fileName(cleaned.replace(/\/+$/, ""));
    return base ? `${base}/` : "";
  }
  if (cleaned.length <= 28) return cleaned;
  const base = fileName(cleaned.replace(/\/+$/, ""));
  return base ? `${base}/` : "";
}

function cleanFileBasename(arg: string): string | null {
  if (!isCleanTargetPath(arg)) return null;
  if (arg.endsWith("/")) return null;
  const base = fileName(arg);
  if (!base || base.length > 42) return null;
  if (!/[A-Za-z0-9]/.test(base)) return null;
  // Require either a file extension, a dotfile, or a slash path so random expressions aren't mistaken for files.
  if (!base.includes(".") && !arg.includes("/")) return null;
  return base;
}

function firstGitSubcommand(args: string[]): { sub: string; rest: string[] } {
  const flagsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (flagsWithValue.has(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    return { sub: tok, rest: args.slice(i + 1) };
  }
  return { sub: "", rest: [] };
}

function extractInspectFile(cmd: string, args: string[]): string | null {
  const flagsWithValue: Record<string, Set<string>> = {
    head: new Set(["-n", "-c"]),
    tail: new Set(["-n", "-c"]),
    sed: new Set(["-e", "-f", "-i"]),
    awk: new Set(["-F", "-v", "-f"]),
    gawk: new Set(["-F", "-v", "-f"]),
    jq: new Set(["--arg", "--argjson", "--slurpfile", "--rawfile", "-f"]),
    yq: new Set(["-f"]),
    cat: new Set([]),
    bat: new Set(["-r", "--line-range", "-l", "--language"]),
    nl: new Set(["-b", "-n", "-s", "-v", "-w"]),
    wc: new Set([]),
  };
  const takeVal = flagsWithValue[cmd] ?? new Set<string>();
  const skipFirstPositional =
    (cmd === "sed" && !args.includes("-e") && !args.includes("-f")) ||
    ((cmd === "awk" || cmd === "gawk") && !args.includes("-f")) ||
    (cmd === "jq" && !args.includes("-f"));

  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (takeVal.has(tok)) {
      i += tok === "--arg" || tok === "--argjson" ? 2 : 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
  }
  const files = (skipFirstPositional ? positionals.slice(1) : positionals)
    .map(cleanFileBasename)
    .filter((name): name is string => Boolean(name));
  if (files.length === 1) return files[0];
  return null;
}

function humanizeStage(stageTokens: string[], fullPipeline: string[][]): string | null {
  const tokens = stripLeadingWrappers(stageTokens);
  if (!tokens.length) return null;

  const cmd = fileName(tokens[0]);
  const args = tokens.slice(1);
  const lastStage = fullPipeline.length > 1 ? stripLeadingWrappers(fullPipeline[fullPipeline.length - 1]) : null;
  const lastBin = lastStage?.[0] ? fileName(lastStage[0]) : "";

  // Pure boilerplate commands that shouldn't pollute multi-step summaries.
  if (cmd === "set" || cmd === "shopt" || cmd === "ulimit" || cmd === "export" || cmd === "unset" || cmd === "true" || cmd === ":") {
    return null;
  }

  // `ls` / `eza` / `exa` / `ll` / `dir`
  if (cmd === "ls" || cmd === "ll" || cmd === "la" || cmd === "eza" || cmd === "exa" || cmd === "dir") {
    const target = args.find((a) => isCleanTargetPath(a));
    const dir = target ? shortCleanDir(target) : "";
    return dir ? `list directory ${dir}` : "list directory";
  }

  // `find` / `fd` / `tree`
  if (cmd === "find" || cmd === "fd" || cmd === "tree") {
    const target = args.find((a) => isCleanTargetPath(a));
    const dir = target ? shortCleanDir(target).replace(/\/$/, "") : "";
    if (lastBin === "wc") {
      return dir ? `count files in ${dir}` : "count files";
    }
    return dir ? `list files in ${dir}` : "list files";
  }

  // `git`
  if (cmd === "git") {
    const { sub, rest } = firstGitSubcommand(args);
    switch (sub) {
      case "status":
        return "check git status";
      case "diff":
        return "inspect git diff";
      case "log":
      case "shortlog":
        return "view git log";
      case "show": {
        const refFile = rest.find((a) => !a.startsWith("-") && a.includes(":"));
        if (refFile) {
          const pathPart = refFile.slice(refFile.indexOf(":") + 1);
          const base = cleanFileBasename(pathPart);
          if (base) return `inspect ${base}`;
        }
        return "inspect git commit";
      }
      case "fetch":
      case "pull":
        return "fetch repository updates";
      case "checkout":
      case "switch":
        return "switch git branch";
      case "branch":
        return "check git branches";
      case "remote":
        return !rest.length || rest[0].startsWith("-") || rest[0] === "get-url" || rest[0] === "show"
          ? "inspect git remotes" : "manage git remotes";
      case "commit":
        return "create git commit";
      case "push":
        return "push branch";
      case "merge":
        return "merge git branch";
      case "rebase":
        return "rebase git branch";
      case "stash":
        return "update git stash";
      case "worktree":
        return "manage git worktree";
      case "rev-parse":
      case "merge-base":
      case "describe":
        return "check git revision";
      case "add":
        return "stage git changes";
      case "reset":
      case "restore":
        return "reset git changes";
      case "clone":
        return "clone repository";
      case "grep":
        return "search codebase";
      case "ls-files":
        return "list tracked files";
      default:
        return sub ? `run git ${sub}` : "run git";
    }
  }

  if (cmd === "terminalx" || cmd === "tnx") {
    if (args[0] === "skills" && args[1] === "get") return "read TerminalX skill";
    if (args[0] === "status") return "check TerminalX status";
  }

  // `gh` (GitHub CLI)
  if (cmd === "gh") {
    const [group, action, ...rest] = args.filter((a) => !a.startsWith("-"));
    if (group === "pr") {
      if (action === "list") return "list pull requests";
      const prUrl = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)\/?(?:[?#].*)?$/i;
      const prNum = rest[0]?.match(prUrl)?.[1] ?? rest.find((arg) => /^#?\d+$/.test(arg))?.replace(/^#/, "");
      const target = prNum ? `pull request #${prNum}` : "pull request";
      if (action === "diff") return `fetch ${target} diff`;
      if (action === "create") return "create pull request";
      if (action === "merge") return `merge ${target}`;
      if (action === "edit") return `update ${target}${args.includes("--title") ? " title" : ""}`;
      if (action === "checks") return `check ${target} CI status`;
      if (action === "comment" || action === "review") return `review ${target}`;
      return `check ${target}`;
    }
    if (group === "run" || group === "workflow") return "inspect CI run";
    if (group === "issue") return "check GitHub issue";
    if (group === "api") return "query GitHub API";
    return "run GitHub CLI";
  }

  // Search commands
  if (cmd === "rg" || cmd === "ripgrep" || cmd === "grep" || cmd === "egrep" || cmd === "fgrep" || cmd === "ag" || cmd === "ack") {
    return "search codebase";
  }

  // File inspection commands
  if (
    cmd === "cat" ||
    cmd === "bat" ||
    cmd === "head" ||
    cmd === "tail" ||
    cmd === "sed" ||
    cmd === "awk" ||
    cmd === "gawk" ||
    cmd === "nl" ||
    cmd === "less" ||
    cmd === "more" ||
    cmd === "wc" ||
    cmd === "stat" ||
    cmd === "file" ||
    cmd === "jq" ||
    cmd === "yq"
  ) {
    const base = extractInspectFile(cmd, args);
    return base ? `inspect ${base}` : "inspect file";
  }

  // Rust / Cargo
  if (cmd === "cargo") {
    const sub = args.find((a) => !a.startsWith("-") && !a.startsWith("+")) ?? "";
    switch (sub) {
      case "test":
      case "nextest":
        return "run Rust tests";
      case "clippy":
        return "run Rust clippy";
      case "check":
        return "check Rust build";
      case "build":
        return "check Rust build";
      case "fmt":
        return "check Rust formatting";
      case "run":
        return "run Rust binary";
      default:
        return sub ? `run cargo ${sub}` : "run cargo";
    }
  }

  // Direct test runners
  if (
    cmd === "vitest" ||
    cmd === "jest" ||
    cmd === "pytest" ||
    cmd === "mocha" ||
    cmd === "ava" ||
    cmd === "rspec" ||
    cmd === "phpunit" ||
    cmd === "playwright"
  ) {
    return "run tests";
  }

  // Direct typecheck / build / lint
  if (cmd === "tsc") return "run typecheck and build";
  if (cmd === "vite" || cmd === "esbuild" || cmd === "rollup" || cmd === "webpack" || cmd === "turbo" || cmd === "next") {
    const sub = args.find((a) => !a.startsWith("-")) ?? "";
    if (sub === "build") return "run typecheck and build";
    if (sub === "dev" || sub === "preview") return "start dev server";
    return `run ${cmd}`;
  }
  if (cmd === "eslint" || cmd === "prettier" || cmd === "biome" || cmd === "ruff" || cmd === "flake8") {
    return "run linter";
  }

  // JS/TS package managers & runners
  if (cmd === "pnpm" || cmd === "npm" || cmd === "yarn" || cmd === "bun" || cmd === "npx" || cmd === "pnpx") {
    const skipVal = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "-w"]);
    const filtered: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (skipVal.has(tok)) {
        i++;
        continue;
      }
      if (tok.startsWith("-")) continue;
      filtered.push(tok);
    }
    let idx = 0;
    if (filtered[idx] === "exec" || filtered[idx] === "run" || filtered[idx] === "dlx") idx++;
    const sub = filtered[idx] ?? "";
    const sub2 = filtered[idx + 1] ?? "";
    if (sub === "test" || sub === "vitest" || sub === "jest" || sub === "playwright" || sub.startsWith("test:")) {
      return "run tests";
    }
    if (sub === "tsc" || sub === "typecheck" || sub === "build" || sub.startsWith("build:") || (sub === "vite" && sub2 === "build")) {
      return "run typecheck and build";
    }
    if (sub === "lint" || sub.startsWith("lint:") || sub === "eslint" || sub === "prettier" || sub === "biome") {
      return "run linter";
    }
    if (sub === "install" || sub === "i" || sub === "ci" || sub === "add" || sub === "update") {
      return "install dependencies";
    }
    if (sub === "dev" || sub === "start" || sub === "serve") {
      return "start dev server";
    }
    if (sub === "format" || sub === "fmt") {
      return "format code";
    }
    return sub ? `run ${cmd} ${sub}` : `run ${cmd}`;
  }

  // `make`
  if (cmd === "make") {
    const target = args.find((a) => !a.startsWith("-") && !a.includes("="));
    if (target === "test" || target === "check") return "run tests";
    if (!target || target === "build" || target === "all") return "run build";
    return `run make ${target}`;
  }

  // `swift` & `go`
  if (cmd === "swift") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "test") return "run tests";
    if (sub === "build") return "run Swift build";
    return "run Swift command";
  }
  if (cmd === "go") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "test") return "run tests";
    if (sub === "build") return "run Go build";
    if (sub === "vet") return "run Go vet";
    return "run Go command";
  }

  // HTTP / Network
  if (cmd === "curl" || cmd === "wget" || cmd === "http" || cmd === "xh") {
    return "fetch URL";
  }

  // Remote SSH / SCP
  if (cmd === "ssh" || cmd === "scp" || cmd === "sftp" || cmd === "rsync") {
    return "run remote SSH command";
  }

  // Script interpreters
  if (cmd === "node" || cmd === "tsx" || cmd === "ts-node" || cmd === "deno" || cmd === "python" || cmd === "python3" || cmd === "ruby") {
    if (cmd === "deno" && args[0] === "test") return "run tests";
    if ((cmd === "python" || cmd === "python3") && args.includes("-m")) {
      const mIdx = args.indexOf("-m");
      const mod = args[mIdx + 1];
      if (mod === "pytest" || mod === "unittest") return "run tests";
    }
    const scriptArg = args.find((a) => !a.startsWith("-") && cleanFileBasename(a));
    if (scriptArg) {
      const base = cleanFileBasename(scriptArg);
      if (base) return `run ${base}`;
    }
    if (args.includes("-e") || args.includes("-c")) {
      return cmd.startsWith("python") ? "run Python script" : "run script";
    }
    return `run ${cmd}`;
  }

  // File & process operations
  if (cmd === "mkdir") return "create directory";
  if (cmd === "rm") return "remove files";
  if (cmd === "mv") return "move files";
  if (cmd === "cp") return "copy files";
  if (cmd === "chmod" || cmd === "chown") return "update permissions";
  if (cmd === "ln") return "create symlink";
  if (cmd === "touch") return "create file";
  if (cmd === "ps" || cmd === "pgrep" || cmd === "lsof") return "inspect running processes";
  if (cmd === "kill" || cmd === "pkill") return "stop process";
  if (cmd === "docker" || cmd === "podman") return "run Docker command";
  if (cmd === "kubectl") return "run Kubernetes command";
  if (cmd === "sqlite3" || cmd === "psql" || cmd === "mysql") return "query database";
  if (cmd === "tar" || cmd === "unzip" || cmd === "zip" || cmd === "gzip") return "archive or extract files";
  if (cmd === "echo" || cmd === "printf") return "print output";
  if (cmd === "sleep") return "wait";
  if (cmd === "pwd") return "check working directory";
  if (cmd === "cd") return "change directory";
  if (cmd === "which" || cmd === "type") return "locate command";
  if (cmd === "env" || cmd === "printenv") return "check environment";
  if (cmd === "for" || cmd === "while" || cmd === "until" || cmd === "if" || cmd === "case") {
    return "run shell script";
  }

  // Clean fallback: never leak flags, regexes, pipes, or paths.
  const safeBin = cmd.replace(/[^A-Za-z0-9._-]/g, "");
  return safeBin ? `run ${safeBin}` : "run shell command";
}

/**
 * Priority 2: deterministic plain-English translation for raw shell commands
 * when no structured description/toolSummary is supplied (e.g. Codex `exec_command`,
 * raw Bash, or ACP `execute`).
 */
export function humanizeShellCommand(rawCommand: string): string {
  const joined = rawCommand
    .replace(/[ \t]*\\\r?\n[ \t]*/g, " ")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .trim();
  if (!joined) return "run shell command";

  const unwrapped = unwrapShellInvocation(joined);
  const segments = splitCommandChain(unwrapped);

  const intents: string[] = [];
  const pushIntent = (intent: string | null) => {
    if (!intent) return;
    if (intents[intents.length - 1] === intent) return;
    if (!intents.includes(intent)) intents.push(intent);
  };

  let sawChangeDir = false;
  let sawPwd = false;

  for (const segment of segments) {
    const pipeline = splitPipeline(segment).map(tokenizeStage).filter((t) => t.length > 0);
    if (!pipeline.length) continue;
    const primaryTokens = stripLeadingWrappers(pipeline[0]);
    if (!primaryTokens.length) continue;
    const primaryBin = fileName(primaryTokens[0]);

    // Skip noisy separator banners (`echo "--- foo ---"`) and mid-chain `cd` / `pwd` when other work exists.
    if (primaryBin === "cd") {
      sawChangeDir = true;
      continue;
    }
    if (primaryBin === "pwd") {
      sawPwd = true;
      continue;
    }
    if ((primaryBin === "echo" || primaryBin === "printf") && segments.length > 1) {
      continue;
    }

    pushIntent(humanizeStage(pipeline[0], pipeline));
  }

  if (intents.length === 0) {
    if (sawPwd) return "check working directory";
    if (sawChangeDir) return "change directory";
    return "run shell command";
  }

  if (intents.length === 1) return intents[0];
  if (intents.length === 2) return `${intents[0]} and ${intents[1]}`;

  const three = `${intents[0]}, ${intents[1]}, and ${intents[2]}`;
  if (three.length <= 72) return three;
  return `${intents[0]} and ${intents[1]}`;
}

/**
 * Full human-readable summary for a shell tool call:
 * Priority 1: structured description (`input.description`, `input.toolSummary`, `input.summary`, `input.title`, or human `call.title`).
 * Priority 2: deterministic `humanizeShellCommand(command)`.
 */
export function shellSummaryOf(call: ToolCall): string {
  const rawCommand = shellCommandInput(call.input);
  const described = extractShellDescription(call, rawCommand);
  const summary = described || (rawCommand.trim() ? humanizeShellCommand(rawCommand) : "shell command");
  // The row already supplies "Ran" or "Running".
  return summary.replace(/^run\s+(?=\S)/i, "");
}
