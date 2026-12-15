// PRO-140: where a value comes from, on the Settings pages: source badges, the
// row menu of a setting kept in the user file, Open settings.json, the Can't
// save toast and the badges legend. The words come from src/lib/settingSources.
import { Children, isValidElement, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { thisComputer, fileManager } from "@/lib/platform";
import { bindingText, isMac } from "@/lib/shortcuts";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { configuration, type SettingsEditor } from "@/lib/configuration";
import { AlertCircle, Check, ChevronDown, Code, Copy, FileJson, FileText, Folder, FolderGit2, Lock, MousePointer2, UserRound, UserRoundPen, X, Zap } from "@/icons";
import { Button } from "@/components/ui/button";
import { InNoticeColumn } from "@/components/ui/NoticeColumn";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { showError } from "@/lib/errorToasts";
import { createSettingsFile, dismissSaveFailure, useSettingsFile, type SettingsFileStatus } from "@/lib/settingsFile";
import {
  cantSaveCopy, cantSaveEffect, cantSaveStays, cantSaveTitle, effectSentence, formatSettingValue, setUserKeys, SOURCE_BADGES, type SourceBadgeKind,
} from "@/lib/settingSources";
import type { SettingsFileLayer, SettingsFileProblem } from "@/types/settingsSources";
import { settingValueLabel, userKeyDefault } from "./SettingRowActions";

const TONES = {
  managed: "bg-warning/10 text-warning",
  project: "bg-info/10 text-info",
  overrides: "bg-warning/10 text-warning",
  neutral: "bg-veil-strong text-muted-foreground",
} as const;
const BADGE_ICONS = { managed: Lock, project: FolderGit2, overridesProject: UserRound, yours: UserRound } as const;
const badgeClass = "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-xs font-normal [&_svg]:size-3 [&_svg]:shrink-0";

/** A source badge; with `onClick` it is the button that opens "Where this value comes from". */
export function SourceBadge({ kind, label, ...button }: { kind: SourceBadgeKind; label?: string } & ComponentProps<"button">) {
  const badge = SOURCE_BADGES[kind];
  const shownLabel = label ?? badge.label;
  const Icon = BADGE_ICONS[kind];
  const content = <><Icon aria-hidden />{shownLabel}</>;
  if (!button.onClick && !button["aria-haspopup"]) return <span data-source-badge={kind} className={cn(badgeClass, TONES[badge.tone])}>{content}</span>;
  return <button type="button" data-source-badge={kind} {...button} className={cn(badgeClass, TONES[badge.tone], "outline-none hover:brightness-110 focus-visible:ring-2 focus-visible:ring-ring/40", button.className)}>{content}</button>;
}

/** The name of a settings file in a sentence or a button: the repository-relative path for repository files. */
export function shortFileName(displayPath: string): string {
  const repository = displayPath.lastIndexOf("/.terminalx/");
  if (repository >= 0) return displayPath.slice(repository + 1);
  return displayPath.slice(Math.max(displayPath.lastIndexOf("/"), displayPath.lastIndexOf("\\")) + 1);
}

export const EDITORS: readonly { label: string; id: SettingsEditor }[] = [
  { label: "Cursor", id: "cursor" },
  { label: "VS Code", id: "vscode" },
  { label: "Zed", id: "zed" },
];

/** Open a settings file in its default app or a named one; a failure becomes an error toast. */
export async function openSettingsPath(path: string, displayPath: string, app?: { label: string; id: SettingsEditor }): Promise<void> {
  try {
    await configuration.openFile(path, app?.id ?? null);
  } catch (error) {
    showError(app ? `Couldn’t open ${displayPath} in ${app.label}` : `Couldn’t open ${displayPath}`, error);
  }
}

export async function revealSettingsPath(path: string, displayPath: string): Promise<void> {
  try {
    await revealItemInDir(path);
  } catch (error) {
    showError(`Couldn’t show ${displayPath} in ${fileManager}`, error);
  }
}

/** The user file's path as shown; a runtime older than PRO-140 sends only the absolute path. */
export const shownPath = (file: Pick<SettingsFileStatus, "path" | "displayPath">) => file.displayPath || file.path;

/** The user file exists before anything opens it, so an editor never opens nothing. */
async function ensureUserFile(file: SettingsFileStatus): Promise<void> {
  if (!file.exists) await createSettingsFile();
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string") return node.trim();
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).filter(Boolean).join(" ").trim();
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

function firstTextLeaf(node: ReactNode): string | undefined {
  if (typeof node === "string") {
    const trimmed = node.trim();
    return trimmed || undefined;
  }
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = firstTextLeaf(child);
      if (found) return found;
    }
    return undefined;
  }
  if (isValidElement<{ children?: ReactNode }>(node)) return firstTextLeaf(node.props.children);
  return undefined;
}

function findSelectedOptionLabel(node: ReactNode, selectedValue: string): string | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    if (child.type === "option" && String(child.props.value ?? "") === selectedValue) {
      const text = nodeText(child.props.children as ReactNode);
      if (text) return text;
    }
    const nested = findSelectedOptionLabel(child.props.children as ReactNode, selectedValue);
    if (nested) return nested;
  }
  return undefined;
}

function findSelectedRadioLabel(node: ReactNode): string | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    if (
      child.props.role === "radio"
      && (child.props["aria-checked"] === true || child.props["aria-checked"] === "true" || child.props.checked === true)
    ) {
      const ariaLabel = typeof child.props["aria-label"] === "string" ? child.props["aria-label"].trim() : "";
      if (ariaLabel) return ariaLabel;
      const leaf = firstTextLeaf(child.props.children as ReactNode);
      if (leaf) return leaf;
    }
    const nested = findSelectedRadioLabel(child.props.children as ReactNode);
    if (nested) return nested;
  }
  return undefined;
}

function extractPrimaryControlLabel(node: ReactNode, depth = 0): string | undefined {
  if (!node || depth > 8) return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = extractPrimaryControlLabel(child, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  const props = node.props;

  // Segmented control: { value, options: [{ value, label, "aria-label"? }] }
  if (Array.isArray(props.options) && props.value !== undefined) {
    const match = (props.options as Array<Record<string, unknown>>).find((opt) => opt && opt.value === props.value);
    if (match) {
      const text = nodeText(match.label as ReactNode) || (typeof match["aria-label"] === "string" ? match["aria-label"].trim() : "");
      if (text) return text;
    }
  }

  // Native <select value={...}>
  if (node.type === "select" && props.value !== undefined) {
    const text = findSelectedOptionLabel(props.children as ReactNode, String(props.value));
    if (text) return text;
  }

  // Custom radiogroup with role="radio" items (e.g. Theme, Accent, Markdown style)
  if (props.role === "radiogroup") {
    const text = findSelectedRadioLabel(props.children as ReactNode);
    if (text) return text;
  }

  // Switch / boolean toggle (ignore radio inputs)
  if (typeof props.checked === "boolean" && props.type !== "radio" && props.role !== "radio") {
    return props.checked ? "On" : "Off";
  }

  return extractPrimaryControlLabel(props.children as ReactNode, depth + 1);
}

function extractInputFallbackValue(node: ReactNode, depth = 0): unknown {
  if (!node || depth > 8) return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = extractInputFallbackValue(child, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (node.type === "input" && node.props.value !== undefined && node.props.type !== "radio" && node.props.type !== "checkbox") {
    return node.props.value;
  }
  return extractInputFallbackValue(node.props.children as ReactNode, depth + 1);
}

function resolveUserFileBadgeLabel(
  control: ReactNode,
  setKeys: readonly string[],
  preferences?: Record<string, unknown>,
): string | undefined {
  const fromControl = extractPrimaryControlLabel(control);
  if (fromControl) return fromControl;

  if (preferences) {
    for (const key of setKeys) {
      if (!key.startsWith("preferences.")) continue;
      const prop = key.slice("preferences.".length);
      if (prop in preferences) {
        const formatted = formatSettingValue(preferences[prop], key);
        if (formatted) return formatted;
      }
    }
  }

  const rawInput = extractInputFallbackValue(control);
  if (rawInput !== undefined) {
    const coerced = typeof rawInput === "string" && /^\d+(\.\d+)?$/.test(rawInput.trim()) ? Number(rawInput.trim()) : rawInput;
    const formatted = formatSettingValue(coerced, setKeys[0]);
    if (formatted) return formatted;
  }

  return undefined;
}

/**
 * The selected value badge beside the title of a registry row kept in the user
 * file, while the file sets one of the row's keys. The row's one “…” menu
 * (Reset to default, Copy setting link, Saved in …) is SettingRowActions (PRO-374).
 */
export function UserFileRowAccessory({ keys, control }: { keys: readonly string[]; control?: ReactNode }) {
  const { file } = useSettingsFile();
  const set = file ? setUserKeys(keys, file.setKeys ?? []) : [];
  if (!file || !set.length) return null;
  const label = resolveUserFileBadgeLabel(control, set, file.preferences);
  return <SourceBadge kind="yours" label={label} />;
}

/** Where each app in Open in comes from: its colour on a small tile, as the design draws them (11.10). */
const OPEN_IN: readonly { label: string; icon: typeof Code; tone: string; editor?: (typeof EDITORS)[number] }[] = [
  { label: fileManager, icon: Folder, tone: "text-info" },
  { label: "Cursor", icon: MousePointer2, tone: "text-foreground", editor: EDITORS[0] },
  { label: "VS Code", icon: Code, tone: "text-info", editor: EDITORS[1] },
  { label: "Zed", icon: Zap, tone: "text-accent", editor: EDITORS[2] },
];

const GIT_WORDS = { committed: "committed", ignored: "ignored by git", untracked: "not committed" } as const;

/** A file the split button can open: the user file, or one of the project's two. */
interface OpenTarget { key: string; title: string; detail: string; path: string; displayPath: string; exists: boolean; icon: typeof Code; problemLine: number | null; broken: boolean }

/**
 * Open settings.json, top right of every Settings page, with its Open / Open in / Copy path menu. On a project's pages
 * (design 11.10) it opens the project's shared file and lists the project's two files beside Your settings.
 */
export function OpenSettingsFileButton({ projectPath }: { projectPath?: string | null }) {
  const { file } = useSettingsFile();
  const projectFiles = useProjectFiles(projectPath ?? null);
  const [menu, setMenu] = useState(false);
  if (!file) return null;
  const userPath = shownPath(file);
  const user: OpenTarget = { key: "user", title: "Your settings", detail: userPath, path: file.path, displayPath: userPath, exists: true, icon: UserRound, problemLine: file.problem?.line ?? null, broken: !!file.problem };
  const project = (projectFiles ?? []).filter((layer) => (layer.layer === "repositoryShared" || layer.layer === "repositoryLocal") && layer.path).map((layer): OpenTarget => {
    const displayPath = layer.displayPath ?? layer.path!;
    const name = shortFileName(displayPath);
    const state = !layer.exists ? "none yet" : layer.git ? GIT_WORDS[layer.git] : null;
    return { key: layer.layer, title: LAYER_TITLE[layer.layer], detail: state ? `${name} · ${state}` : name, path: layer.path!, displayPath, exists: layer.exists, icon: layer.layer === "repositoryShared" ? FolderGit2 : UserRoundPen, problemLine: layer.problem?.line ?? null, broken: !!layer.problem };
  });
  // Shared first, as the design opens it; a project without one opens its local file, else explicitly offers personal settings.
  const ordered = [...project].sort((a, b) => Number(b.key === "repositoryShared") - Number(a.key === "repositoryShared"));
  const current = ordered.find((target) => target.exists) ?? user;
  const name = current === user ? `personal ${shortFileName(current.displayPath)}` : shortFileName(current.displayPath);
  const line = current.problemLine;
  const broken = current.broken;
  const prepare = () => current === user ? ensureUserFile(file) : Promise.resolve();
  const open = (target: OpenTarget, app?: (typeof EDITORS)[number]) => void (target === user ? ensureUserFile(file) : Promise.resolve())
    .then(() => openSettingsPath(target.path, target.displayPath, app), (error: unknown) => showError(`Couldn’t create ${target.displayPath}`, error));
  const reveal = () => void prepare().then(() => revealSettingsPath(current.path, current.displayPath), (error: unknown) => showError(`Couldn’t create ${current.displayPath}`, error));
  const copy = () => void copyText(current.path).catch((error: unknown) => showError("Couldn’t copy the path", error));
  const openIn = (index: number) => { const app = OPEN_IN[index]; if (!app) return; if (app.editor) open(current, app.editor); else reveal(); };
  const part = "inline-flex h-7 shrink-0 items-center whitespace-nowrap text-xs outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40";
  const targets = [user, ...ordered];
  return <div data-open-settings-file="" className={cn("flex min-w-0 items-stretch overflow-hidden rounded-control border border-border-control bg-surface-subtle", broken ? "text-destructive" : "text-foreground", menu && "bg-surface-hover")}>
    <button type="button" onClick={() => open(current)} className={cn(part, "min-w-0 gap-1.5 px-2.5 [&_svg]:size-3.5 [&_svg]:shrink-0")}>
      <FileJson aria-hidden className={broken ? "text-destructive" : "text-muted-foreground"} />
      {/* A long path is cut, never the strip's other buttons (the window's own, on Windows and Linux). */}
      <span className="min-w-0 truncate">Open <span className="font-mono">{name}</span>{line != null && <> · line {line}</>}</span>
    </button>
    <DropdownMenu open={menu} onOpenChange={setMenu}>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={`More ways to open ${name}`} className={cn(part, "border-l border-hairline px-1.5 [&_svg]:size-3.5")}><ChevronDown aria-hidden /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-custom-digit-menu="" className="w-[18rem]" onKeyDown={(event) => {
        const digit = /^[1-4]$/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey;
        const copyKeys = (isMac ? event.metaKey : event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "c";
        if (!digit && !copyKeys) return;
        event.preventDefault();
        event.stopPropagation();
        setMenu(false);
        if (digit) openIn(Number(event.key) - 1); else copy();
      }}>
        <DropdownMenuLabel>Open</DropdownMenuLabel>
        {targets.map((target) => {
          const Icon = target.icon;
          return <DropdownMenuItem key={target.key} disabled={!target.exists} data-current={target === current ? "" : undefined} onSelect={() => open(target)} className="items-start data-current:bg-selected">
            <Icon className="mt-0.5" />
            <span className="flex min-w-0 flex-col"><span>{target.title}</span><span className="truncate text-xs text-faint">{target.detail}</span></span>
          </DropdownMenuItem>;
        })}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Open in</DropdownMenuLabel>
        {OPEN_IN.map((app, index) => {
          const Icon = app.icon;
          return <DropdownMenuItem key={app.label} onSelect={() => openIn(index)}>
            <span aria-hidden className="grid size-[18px] shrink-0 place-items-center rounded-[4px] bg-veil-strong"><Icon className={cn("size-[11px]!", app.tone)} /></span>
            {app.label}
            <span aria-hidden className="ml-auto pl-4 text-2xs text-faint">{index + 1}</span>
          </DropdownMenuItem>;
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={copy}><Copy />Copy path<kbd aria-hidden className="ml-auto rounded border border-hairline px-1 font-sans text-2xs text-faint">{bindingText("mod+shift+c")}</kbd></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

const LAYER_TITLE = { repositoryShared: "Project · shared", repositoryLocal: "Project · local" } as Record<string, string>;

/** A project's settings files for the split button; none without a project. */
function useProjectFiles(projectPath: string | null): SettingsFileLayer[] | null {
  const [files, setFiles] = useState<{ path: string; files: SettingsFileLayer[] } | null>(null);
  useEffect(() => {
    if (!projectPath) return;
    let live = true;
    const read = () => configuration.files(projectPath).then((next) => { if (live) setFiles({ path: projectPath, files: next }); }, () => {});
    let stop: (() => void) | undefined;
    void read();
    void Promise.resolve().then(() => configuration.watch(projectPath, () => void read())).then((unwatch) => { if (live) stop = unwatch; else unwatch(); }, () => {});
    return () => { live = false; stop?.(); };
  }, [projectPath]);
  return projectPath && files?.path === projectPath ? files.files : null;
}

/**
 * A save refused because the user file is invalid (09.43): which file and line,
 * the parser's words, and what stays in effect. It stays until closed, and goes
 * once the file is valid again.
 */
export function CantSaveToast({ settingTitle }: {
  /** The title of the setting kept at a user-file key ("preferences.sendKey"), so the toast names what stayed. */
  settingTitle?: (key: string) => string | undefined;
} = {}) {
  const { file, saveFailure } = useSettingsFile();
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  const problem = file?.problem;
  if (!file || !problem || !saveFailure) return null;
  const displayPath = shownPath(file);
  const title = cantSaveTitle(displayPath, problem);
  // The setting whose change was refused, and the value it keeps: the file's last good value, else its default.
  const stayed = (saveFailure.keys ?? []).map((key) => ({ key, title: settingTitle?.(`preferences.${key}`) })).find((entry) => entry.title);
  const stayedValue = stayed && settingValueLabel(file.preferences?.[stayed.key] ?? userKeyDefault(`preferences.${stayed.key}`), `preferences.${stayed.key}`);
  const onCopy = () => {
    window.clearTimeout(reset.current);
    copyText(cantSaveCopy(displayPath, problem)).then(() => setCopy("copied"), () => setCopy("failed"));
    reset.current = window.setTimeout(() => setCopy("idle"), 2000);
  };
  // In the window's notice column with the toasts, so the two never land on each other (#1499).
  return <InNoticeColumn><div role="alert" aria-labelledby="cant-save-title" data-cant-save="" className="pointer-events-auto flex w-full items-start gap-2.5 rounded-xl bg-popover p-3.5 text-sm text-card-foreground tx-elevated animate-fade-in">
    <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
    <div className="min-w-0 flex-1">
      <div id="cant-save-title" className="font-medium">{title}</div>
      <p className="mt-0.5 break-words text-xs text-muted-foreground">
        {stayed?.title ? cantSaveStays(stayed.title, stayedValue) : <>{problem.key && <span className="font-mono text-foreground">{problem.key}</span>}{problem.key && ": "}{problem.message.replace(/\.$/, "")}. {cantSaveEffect(problem)}</>}
      </p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void openSettingsPath(file.path, displayPath)}><FileText />Open file</Button>
        <Button size="sm" variant="ghost" className="hairline" onClick={onCopy}>
          {copy === "copied" ? <Check className="text-add" /> : <Copy />}
          {copy === "copied" ? "Copied" : copy === "failed" ? "Couldn’t copy" : "Copy error"}
        </Button>
      </div>
    </div>
    <button type="button" aria-label="Close" onClick={() => dismissSaveFailure(saveFailure.id)} className="rounded-sm p-0.5 text-faint hover:bg-veil-strong hover:text-foreground"><X className="size-3.5" /></button>
  </div></InNoticeColumn>;
}

const LEGEND: Record<SourceBadgeKind, ReactNode> = {
  managed: `set by a managed policy on ${thisComputer}; read-only`,
  project: <>committed in the repository’s <span className="font-mono">.terminalx/settings.json</span></>,
  overridesProject: <>your <span className="font-mono">.terminalx/settings.local.json</span>, over the project’s value</>,
  yours: "your own settings",
};

/** The badges a layered value can show, from every layer (Layered configuration). */
export const LAYERED_BADGES: readonly SourceBadgeKind[] = ["managed", "project", "overridesProject", "yours"];

/** The badges a page can show, and what each means. Only badges this build produces are listed. */
export function BadgeLegend({ kinds }: { kinds: readonly SourceBadgeKind[] }) {
  if (!kinds.length) return null;
  return <section aria-label="Badges" className="tx-card-calm mt-8 p-4">
    <h3 className="mb-2.5 text-2xs font-medium uppercase tracking-[0.07em] text-faint">Badges</h3>
    <ul className="flex flex-col gap-2">
      {kinds.map((kind) => <li key={kind} className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><SourceBadge kind={kind} />{LEGEND[kind]}</li>)}
    </ul>
  </section>;
}

/** One error in one file, as one sentence: file, line, key, the parser's words and what it does. Its text is `problemText`. */
export function ProblemSentence({ file, problem }: { file: string; problem: SettingsFileProblem }) {
  return <><span className="font-mono">{file}</span>{problem.line != null && <> line {problem.line}</>}: {problem.key && <><span className="font-mono">{problem.key}</span> </>}{problem.message.replace(/\.$/, "")}. {effectSentence(problem.effect)}</>;
}
