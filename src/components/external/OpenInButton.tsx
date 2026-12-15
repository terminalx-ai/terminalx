import { basename } from "@/lib/paths";
import { useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { AppWindow, ChevronDown, Code, Copy, ExternalLink, Folder, GitBranch, RefreshCw, Terminal } from "@/icons";
import {
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { showError } from "@/lib/errorToasts";
import {
  openInDefaultExternalApp,
  openInExternalApp,
  useExternalApps,
  type ExternalApp,
} from "@/lib/externalApps";
import { useHotkey } from "@/lib/hotkeys";
import { fileManager, isMac } from "@/lib/platform";
import { bindingText } from "@/lib/shortcuts";

function AppGlyph({ app }: { app: ExternalApp }) {
  if (app.icon) {
    return (
      <img
        src={app.icon}
        alt=""
        aria-hidden
        className="size-4 shrink-0 rounded-[3px] object-contain"
        draggable={false}
      />
    );
  }
  const Icon =
    app.category === "terminal"
      ? Terminal
      : app.category === "git"
        ? GitBranch
        : app.category === "ide"
          ? AppWindow
          : Code;
  return (
    <span aria-hidden className="grid size-4 shrink-0 place-items-center rounded-[3px] bg-veil-strong text-muted-foreground">
      <Icon className="size-3" />
    </span>
  );
}

/**
 * Split "Open in" button (PRO-247, design 06.06): primary half opens in the
 * persisted default app (⌘O), chevron half opens the MRU app list (⇧⌘O) with
 * 1–9 digit shortcuts, Finder, Copy path (⌥⌘C), and Choose apps….
 */
export function OpenInSplitButton({
  path,
  line,
  col,
  title,
  variant = "compact",
  enableMenuShortcut = false,
  className,
}: {
  path: string;
  line?: number;
  col?: number;
  /** Short workspace/file name shown in the menu heading ("Open dedupe-permission-cards in"). */
  title?: string;
  /** "icon": the calm session header's one quiet trigger; it opens the same menu, whose rows start with the default app. */
  variant?: "header" | "compact" | "icon";
  /** When true (session header without active Run view), ⇧⌘O opens this menu. */
  enableMenuShortcut?: boolean;
  className?: string;
}) {
  const { apps, defaultApp, refresh } = useExternalApps();
  const [open, setOpen] = useState(false);

  const openMenu = () => {
    setOpen(true);
    void refresh();
  };

  useHotkey(
    "mod+shift+o",
    () => {
      if (!enableMenuShortcut) return false;
      setOpen((was) => !was);
      return true;
    },
    { enabled: enableMenuShortcut },
  );

  const target = { path, line, col };
  const shortName = title || basename(path);
  const heading = line ? `Open at line ${line} in` : `Open ${shortName} in`;

  const handleOpenDefault = () => {
    void openInDefaultExternalApp(target, { onChooseApps: openMenu });
  };

  const handleOpenApp = (appId: string) => {
    setOpen(false);
    void openInExternalApp(appId, target, { onChooseApps: openMenu });
  };

  const handleReveal = () => {
    setOpen(false);
    void revealItemInDir(path).catch((e) => showError(`Couldn’t reveal ${shortName}`, e));
  };

  const handleCopyPath = () => {
    setOpen(false);
    void copyText(path).catch((e) => showError("Couldn’t copy path", e));
  };

  const menuContent = (
    <DropdownMenuContent
      align="end"
      data-custom-digit-menu=""
      data-testid="open-in-menu"
      className="w-[18rem]"
      onKeyDown={(event) => {
        const copyKeys = (isMac ? event.metaKey : event.ctrlKey) && event.altKey && !event.shiftKey && event.code === "KeyC";
        if (copyKeys) {
          event.preventDefault();
          event.stopPropagation();
          handleCopyPath();
          return;
        }
        if (/^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
          const index = Number(event.key) - 1;
          const picked = apps[index];
          if (picked) {
            event.preventDefault();
            event.stopPropagation();
            handleOpenApp(picked.id);
          }
        }
      }}
    >
      <DropdownMenuLabel className="truncate">{heading}</DropdownMenuLabel>
      {apps.length > 0 ? (
        apps.map((app, index) => {
          const isDefault = defaultApp?.id === app.id;
          return (
            <DropdownMenuItem
              key={app.id}
              onSelect={() => handleOpenApp(app.id)}
              data-testid={`open-in-app-${app.id}`}
              className="gap-2"
            >
              <AppGlyph app={app} />
              <span className="min-w-0 flex-1 truncate">{app.name}</span>
              {isDefault && (
                <span className="shrink-0 rounded bg-veil-strong px-1 py-0.5 text-2xs text-faint">
                  default {bindingText("mod+o")}
                </span>
              )}
              {index < 9 && (
                <span aria-hidden className="shrink-0 pl-1 font-mono text-2xs text-faint">
                  {index + 1}
                </span>
              )}
            </DropdownMenuItem>
          );
        })
      ) : (
        <DropdownMenuItem disabled className="text-xs text-faint">
          No supported editors detected
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={handleReveal} data-testid="open-in-finder" className="gap-2">
        <Folder className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="flex-1">{fileManager}</span>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={handleCopyPath} data-testid="open-in-copy-path" className="gap-2">
        <Copy className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="flex-1">Copy path</span>
        <span aria-hidden className="shrink-0 font-sans text-2xs text-faint">
          {bindingText("mod+alt+c")}
        </span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onSelect={(e) => {
          e.preventDefault();
          void refresh();
        }}
        data-testid="open-in-choose-apps"
        className="gap-2"
      >
        <RefreshCw className="size-3.5 shrink-0 text-muted-foreground" />
        <span>Choose apps…</span>
      </DropdownMenuItem>
      <div className="border-t border-hairline px-2.5 py-1.5 text-2xs text-faint">
        Most recently used first · {bindingText("mod+shift+o")} opens this menu
      </div>
    </DropdownMenuContent>
  );

  if (variant === "icon") {
    return (
      <DropdownMenu open={open} onOpenChange={(next) => { setOpen(next); if (next) void refresh(); }}>
        <WithTooltip label={defaultApp ? `Open in ${defaultApp.name} or another app` : "Open in an external app"}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Open in external app menu"
              data-testid="open-in-menu-trigger"
              className={cn("text-muted-foreground hover:text-foreground", open && "bg-veil-raised text-foreground", className)}
            >
              <ExternalLink />
            </Button>
          </DropdownMenuTrigger>
        </WithTooltip>
        {menuContent}
      </DropdownMenu>
    );
  }

  const isHeader = variant === "header";
  const partClass = isHeader
    ? "inline-flex h-full shrink-0 items-center whitespace-nowrap text-xs text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
    : "inline-flex h-7 shrink-0 items-center whitespace-nowrap text-xs text-foreground outline-none transition-colors hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40";

  return (
    <div
      data-testid="open-in-split-button"
      className={cn(
        "flex shrink-0 items-stretch overflow-hidden",
        isHeader ? "border-r border-hairline" : "rounded-md hairline",
        open && "bg-veil-raised",
        className,
      )}
    >
      <button
        type="button"
        onClick={handleOpenDefault}
        title={defaultApp ? `Open in ${defaultApp.name} (${bindingText("mod+o")})` : `Open (${bindingText("mod+o")})`}
        aria-label={defaultApp ? `Open in ${defaultApp.name}` : "Open in default app"}
        data-testid="open-in-default-button"
        className={cn(partClass, "gap-1.5 px-2.5")}
      >
        {defaultApp ? <AppGlyph app={defaultApp} /> : <ExternalLink aria-hidden className="size-3.5 shrink-0" />}
        <span className="max-w-28 truncate">{defaultApp ? defaultApp.name : "Open"}</span>
      </button>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Open in external app menu"
            data-testid="open-in-menu-trigger"
            className={cn(partClass, "border-l border-hairline px-1.5")}
          >
            <span className="inline-flex items-center">
              <ChevronDown aria-hidden className="size-3.5" />
            </span>
          </button>
        </DropdownMenuTrigger>
        {menuContent}
      </DropdownMenu>
    </div>
  );
}

/**
 * Context-menu "Open in" submenu shared by FileTreeView (design 06.05) and ChatLink (PRO-247).
 */
export function OpenInContextSubmenu({
  path,
  line,
  col,
  label = "Open in",
}: {
  path: string;
  line?: number;
  col?: number;
  label?: string;
}) {
  const { apps, defaultApp } = useExternalApps();
  const target = { path, line, col };
  const sectionHeading = line ? `Open at line ${line} in` : "Open in";

  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger data-testid="context-open-in-trigger">
        <ExternalLink /> {label}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="min-w-[14rem]" data-testid="context-open-in-menu">
        <ContextMenuLabel>{sectionHeading}</ContextMenuLabel>
        {apps.length > 0 ? (
          apps.map((app) => (
            <ContextMenuItem
              key={app.id}
              onSelect={() => void openInExternalApp(app.id, target)}
              data-testid={`context-open-in-${app.id}`}
              className="gap-2"
            >
              <AppGlyph app={app} />
              <span className="min-w-0 flex-1 truncate">{app.name}</span>
              {defaultApp?.id === app.id && (
                <span className="shrink-0 text-2xs text-faint">default</span>
              )}
            </ContextMenuItem>
          ))
        ) : (
          <ContextMenuItem onSelect={() => void openInDefaultExternalApp(target)}>
            <AppWindow /> Default app
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => void revealItemInDir(path).catch((e) => showError("Couldn’t reveal path", e))}>
          <Folder /> {fileManager}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void copyText(path).catch((e) => showError("Couldn’t copy path", e))}>
          <Copy /> Copy path
        </ContextMenuItem>
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
