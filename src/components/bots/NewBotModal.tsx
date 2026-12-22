import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LayoutGrid, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { errorMessage } from "@/lib/api";
import { moveBot, type MoveStep } from "@/lib/botMove";
import { patchBotPrefs } from "@/lib/botPrefs";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import { useModels } from "@/lib/models";
import { isMac } from "@/lib/platform";
import { openBot, useSessionStore } from "@/lib/sessions";
import type { Bot, BotAccess, BotCreateOptions, BotRoleTemplate } from "@/types/bots";
import { BotAgentPicker } from "./BotAgentPicker";
import { BotHostPicker } from "./BotHostPicker";
import {
  defaultAvatarForRole,
  resolveBotAvatarBg,
  setBotAvatarConfig,
  type BotAvatarId,
} from "./BotMascotAvatar";
import { BotPicturePopover } from "./BotPicturePopover";
import { BotProjectPicker } from "./BotProjectPicker";
import { BotTemplatesModal } from "./BotTemplatesModal";
import { buildBotHostOptions } from "./botHostOptions";
import { useCloudChoices, useMachineChoices } from "./useBotPlace";

type OpenMenu = null | "avatar" | "host" | "agent" | "project";

const BOT_NAME_MAX_LENGTH = 80;
const BOT_PURPOSE_MAX_LENGTH = 4000;
const PURPOSE_COUNTER_FROM = Math.floor(BOT_PURPOSE_MAX_LENGTH * 0.8);

const MOVE_STEP_LABELS: Record<MoveStep, string> = {
  connecting: "Connecting to host…",
  reading: "Preparing bot…",
  sending: "Moving bot to host…",
  settling: "Finishing setup…",
  bringing: "Moving bot…",
};

function suggestFreeBotName(base: string, existingBots: readonly Bot[]): string {
  const taken = new Set(existingBots.map((b) => b.name.trim().toLowerCase()));
  const clean = base.trim().replace(/\s+\d+$/, "") || base.trim();
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${clean} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${clean} ${Date.now()}`;
}

export function NewBotModal({
  open,
  initialRoleId = null,
  onClose,
  onCreated,
  onManageHosts,
  onManageProjects,
  onOpenTemplatesPage: _onOpenTemplatesPage,
}: {
  open: boolean;
  initialRoleId?: string | null;
  onClose: () => void;
  onCreated?: (bot: Bot) => void;
  onManageHosts?: () => void;
  onManageProjects?: (projectPath?: string | null) => void;
  onOpenTemplatesPage?: (roleId?: string) => void;
}) {
  const botStore = useBotStore();
  const sessions = useSessionStore();
  const allModels = useModels();
  const cloudChoices = useCloudChoices();
  const machineChoices = useMachineChoices();

  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(botStore.templates);
  const [roleTemplateId, setRoleTemplateId] = useState<string>(initialRoleId ?? "cto");
  const [appliedTemplateTitle, setAppliedTemplateTitle] = useState<string | null>(null);
  const [avatarId, setAvatarId] = useState<BotAvatarId>(() =>
    initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi",
  );
  const [avatarColor, setAvatarColor] = useState<string | null>(null);
  const [customImage, setCustomImage] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [hostKey, setHostKey] = useState<string>("local");
  const [useDefaultAgent, setUseDefaultAgent] = useState(true);
  const [selectedHarness, setSelectedHarness] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [effort, setEffort] = useState<string>("");
  const [fastMode, setFastMode] = useState(false);
  const [access, setAccess] = useState<BotAccess>("full");
  const [linkedProjectPath, setLinkedProjectPath] = useState<string | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [moveStep, setMoveStep] = useState<MoveStep | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const userEditedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastInitialRoleRef = useRef<string | null>(null);

  // Load templates when modal opens.
  useEffect(() => {
    if (!open) return;
    if (botStore.templates) {
      setTemplates(botStore.templates);
      return;
    }
    let live = true;
    loadBotTemplates().then(
      (list) => {
        if (live) setTemplates(list);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [open, botStore.templates]);

  // Reset form state only when the modal transitions open (or initialRoleId changes while open),
  // never wiping user input when templates finish loading asynchronously.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const opening = !wasOpenRef.current || lastInitialRoleRef.current !== initialRoleId;
    if (!opening) return;
    wasOpenRef.current = true;
    lastInitialRoleRef.current = initialRoleId;
    userEditedRef.current = false;

    const list = botStore.templates ?? templates;
    const picked = initialRoleId ? list?.find((t) => t.id === initialRoleId) ?? null : null;
    setRoleTemplateId(initialRoleId ?? list?.[0]?.id ?? "cto");
    setAppliedTemplateTitle(picked ? picked.title : null);
    setAvatarId(initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi");
    setAvatarColor(null);
    setCustomImage(null);
    setName(picked ? picked.title : "");
    setDescription(picked ? picked.description : "");
    setHostKey("local");
    setUseDefaultAgent(true);
    setSelectedHarness("");
    setSelectedModel("");
    setEffort("");
    setFastMode(false);
    setAccess(picked?.recommendedAccess ?? "full");
    setLinkedProjectPath(null);
    setOpenMenu(null);
    setTemplatesOpen(false);
    setSubmitted(false);
    setError(null);
    setBusy(false);
    setMoveStep(null);

    const id = window.setTimeout(() => nameRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, initialRoleId, botStore.templates, templates]);

  // If opened with an initialRoleId before templates loaded, hydrate once templates arrive
  // as long as the user hasn't edited the form yet.
  useEffect(() => {
    if (!open || !initialRoleId || userEditedRef.current || !templates?.length) return;
    const picked = templates.find((t) => t.id === initialRoleId);
    if (!picked) return;
    setRoleTemplateId(picked.id);
    setAppliedTemplateTitle(picked.title);
    setAvatarId(defaultAvatarForRole(picked.id));
    setName((prev) => prev || picked.title);
    setDescription((prev) => prev || picked.description);
    setAccess(picked.recommendedAccess ?? "full");
  }, [open, initialRoleId, templates]);

  // Escape hierarchy: Templates modal (handled inside itself) -> open popover -> NewBotModal.
  useEffect(() => {
    if (!open || templatesOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (openMenu) setOpenMenu(null);
        else if (!busy) onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, openMenu, templatesOpen, busy, onClose]);

  // Close popovers on outside click.
  useEffect(() => {
    if (!open || !openMenu) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-new-bot-popover]") || target?.closest("[data-new-bot-trigger]")) return;
      setOpenMenu(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [open, openMenu]);

  const hostOptions = useMemo(
    () => buildBotHostOptions(machineChoices, cloudChoices),
    [machineChoices, cloudChoices],
  );
  const selectedHost = hostOptions.find((h) => h.key === hostKey) ?? hostOptions[0]!;
  const linkedProject = sessions.projects.find((p) => p.path === linkedProjectPath) ?? null;

  const trimmedName = name.trim();
  const duplicateBot = useMemo(
    () =>
      trimmedName
        ? botStore.bots.find((b) => b.name.trim().toLowerCase() === trimmedName.toLowerCase()) ?? null
        : null,
    [botStore.bots, trimmedName],
  );
  const nameSuggestion = useMemo(
    () => (duplicateBot ? suggestFreeBotName(trimmedName, botStore.bots) : null),
    [duplicateBot, trimmedName, botStore.bots],
  );

  const nameError =
    submitted && !trimmedName
      ? "Add a name"
      : duplicateBot
        ? `A bot named "${duplicateBot.name}" already exists.`
        : null;
  const hostError = submitted && selectedHost.unavailable ? `${selectedHost.label} is unavailable (${selectedHost.unavailable}).` : null;
  const purposeTooLong = description.length > BOT_PURPOSE_MAX_LENGTH;

  const topBandColor = customImage ? null : resolveBotAvatarBg(avatarId, avatarColor);

  const applyTemplate = (template: BotRoleTemplate) => {
    userEditedRef.current = true;
    const previousTemplate = appliedTemplateTitle;
    setRoleTemplateId(template.id);
    setAppliedTemplateTitle(template.title);
    setAvatarId(defaultAvatarForRole(template.id));
    setAvatarColor(null);
    setCustomImage(null);
    if (!name.trim() || (previousTemplate && name.trim() === previousTemplate)) {
      const freeName = botStore.bots.some(
        (b) => b.name.trim().toLowerCase() === template.title.toLowerCase(),
      )
        ? suggestFreeBotName(template.title, botStore.bots)
        : template.title;
      setName(freeName);
    }
    setDescription(template.description);
    setAccess(template.recommendedAccess ?? "full");
    setTemplatesOpen(false);
    setOpenMenu(null);
    window.setTimeout(() => nameRef.current?.focus(), 20);
  };

  const resetToBlankBot = (initialPurpose?: string) => {
    userEditedRef.current = true;
    const previousTemplate = appliedTemplateTitle;
    setAppliedTemplateTitle(null);
    setRoleTemplateId(templates?.[0]?.id ?? "cto");
    if (previousTemplate && name.trim() === previousTemplate) {
      setName("");
    }
    if (initialPurpose !== undefined) {
      setDescription(initialPurpose);
    } else if (previousTemplate) {
      setDescription("");
    }
    setAccess("full");
    setTemplatesOpen(false);
    setOpenMenu(null);
    window.setTimeout(() => nameRef.current?.focus(), 20);
  };

  const handleSubmit = async () => {
    if (busy) return;
    setSubmitted(true);
    if (!trimmedName) {
      nameRef.current?.focus();
      return;
    }
    if (purposeTooLong || selectedHost.unavailable) {
      return;
    }

    setBusy(true);
    setError(null);
    setOpenMenu(null);
    setMoveStep(null);

    const chosenTemplateId = roleTemplateId || templates?.[0]?.id || "cto";
    const options: BotCreateOptions = { access };
    if (!useDefaultAgent && selectedHarness) options.harness = selectedHarness;
    if (!useDefaultAgent && selectedModel) options.model = selectedModel;
    if (effort) options.effort = effort;

    const desc = description.trim();
    const projectLine = linkedProject
      ? `\n\n## Linked project\n\n- ${linkedProject.name} (\`${linkedProject.path}\`)\n`
      : "";
    if (desc || projectLine) {
      options.roleText = `# ${trimmedName}\n\n## What you do\n\n${desc || "Act as an autonomous teammate."}${projectLine}\n`;
    }

    try {
      const created = await createBot(chosenTemplateId, trimmedName, options);
      setBotAvatarConfig(created.id, {
        avatarId,
        color: avatarColor,
        customImage,
      });

      const effectiveHarness = !useDefaultAgent && selectedHarness ? selectedHarness : created.harness;
      const effectiveModel = !useDefaultAgent && selectedModel ? selectedModel : created.model;
      const prefPatch: { boundProject?: string; fastMode?: boolean } = {};
      if (linkedProject) prefPatch.boundProject = linkedProject.path;
      if (fastMode && supportsFastMode(effectiveHarness, effectiveModel || null)) {
        prefPatch.fastMode = true;
      }
      if (Object.keys(prefPatch).length > 0) {
        patchBotPrefs(created.id, prefPatch);
      }

      let finalBot = created;
      if (selectedHost.place.kind !== "thisMac") {
        const moved = await moveBot(created, selectedHost.place, (step) => setMoveStep(step));
        finalBot = moved.bot;
      }

      onClose();
      if (onCreated) onCreated(finalBot);
      else openBot(finalBot.id);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
      setMoveStep(null);
    }
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="pointer-events-auto fixed inset-0 z-(--z-dialog) flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (openMenu) {
          setOpenMenu(null);
          return;
        }
        if (!busy) onClose();
      }}
      data-testid="new-bot-modal-backdrop"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-bot-modal-title"
        className="relative flex max-h-[calc(100dvh-2rem)] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl border border-hairline-strong bg-background shadow-elevated"
        data-testid="new-bot-modal"
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            event.preventDefault();
            void handleSubmit();
          }
        }}
      >
        {/* Dynamic top sheen tinted with selected avatar background */}
        <div
          aria-hidden
          style={
            topBandColor
              ? { background: `linear-gradient(180deg, color-mix(in srgb, ${topBandColor} 28%, transparent), transparent)` }
              : undefined
          }
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 h-24 rounded-t-2xl",
            !topBandColor && "bg-gradient-to-b from-white/[0.06] via-white/[0.015] to-transparent",
          )}
        />

        <form
          className="relative flex min-h-0 flex-1 flex-col gap-4 px-5 pt-4 pb-5"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
          data-testid="bots-hire-form"
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h2 id="new-bot-modal-title" className="text-sm font-semibold text-foreground">
                New bot
              </h2>
              {appliedTemplateTitle && (
                <span
                  data-testid="new-bot-applied-template"
                  className="inline-flex items-center gap-1 rounded-full border border-hairline-strong bg-well/80 px-2 py-0.5 text-2xs text-muted-foreground"
                >
                  <span>Template: {appliedTemplateTitle}</span>
                  <button
                    type="button"
                    aria-label="Clear template"
                    onClick={() => resetToBlankBot()}
                    className="rounded-full p-0.5 hover:bg-surface-hover hover:text-foreground"
                  >
                    <X className="size-2.5" />
                  </button>
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              aria-label="Close"
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
              data-testid="new-bot-modal-close"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="-mx-5 min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-0.5 scrollbar-thin">
            {/* Avatar + Inline Name + Duplicate suggestion */}
            <div className="flex items-center gap-4 pt-1">
              <BotPicturePopover
                open={openMenu === "avatar"}
                onOpenChange={(next) => setOpenMenu(next ? "avatar" : null)}
                avatarId={avatarId}
                color={avatarColor}
                customImage={customImage}
                disabled={busy}
                onAvatarChange={(next) => {
                  userEditedRef.current = true;
                  setAvatarId(next);
                }}
                onColorChange={(hex) => {
                  userEditedRef.current = true;
                  setAvatarColor(hex);
                }}
                onCustomImageChange={(dataUrl) => {
                  userEditedRef.current = true;
                  setCustomImage(dataUrl);
                }}
              />

              <div className="min-w-0 flex-1">
                <input
                  ref={nameRef}
                  value={name}
                  maxLength={BOT_NAME_MAX_LENGTH}
                  disabled={busy}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    setName(event.target.value);
                  }}
                  placeholder="Name"
                  aria-label="Bot name"
                  aria-invalid={Boolean(submitted && !trimmedName) || undefined}
                  spellCheck={false}
                  autoComplete="off"
                  className={cn(
                    "w-full min-w-0 rounded-lg bg-transparent text-2xl font-semibold tracking-tight text-foreground outline-none placeholder:text-muted-foreground/65",
                    submitted && !trimmedName && "ring-1 ring-destructive px-2 py-0.5",
                  )}
                  data-testid="bots-hire-name"
                />
                {nameError && (
                  <p role="alert" data-testid="new-bot-name-error" className="mt-1 text-xs text-destructive">
                    {nameError}
                  </p>
                )}
                {nameSuggestion && (
                  <button
                    type="button"
                    onClick={() => {
                      userEditedRef.current = true;
                      setName(nameSuggestion);
                    }}
                    data-testid="new-bot-name-suggestion"
                    className="mt-1.5 inline-flex h-6 max-w-full items-center rounded-md border border-hairline-strong bg-well/70 px-2 text-2xs font-medium text-foreground transition-colors hover:bg-surface-hover"
                  >
                    <span className="truncate">Use {nameSuggestion}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Description / Identity textarea */}
            <div>
              <textarea
                value={description}
                disabled={busy}
                maxLength={BOT_PURPOSE_MAX_LENGTH}
                onChange={(event) => {
                  userEditedRef.current = true;
                  setDescription(event.target.value);
                }}
                placeholder="Who it is and what it does"
                aria-label="Who it is and what it does"
                aria-invalid={purposeTooLong || undefined}
                rows={4}
                className={cn(
                  "min-h-[116px] w-full resize-none rounded-xl border bg-well/60 px-3.5 py-3 text-sm leading-relaxed text-foreground outline-none transition-colors placeholder:text-muted-foreground/65 focus:border-ring/60 disabled:opacity-60",
                  purposeTooLong ? "border-destructive" : "border-hairline-strong",
                )}
                data-testid="new-bot-description"
              />
              {description.length >= PURPOSE_COUNTER_FROM && (
                <p
                  className={cn(
                    "mt-1 text-right text-2xs tabular-nums",
                    purposeTooLong ? "text-destructive" : "text-faint",
                  )}
                >
                  {description.length}/{BOT_PURPOSE_MAX_LENGTH}
                </p>
              )}
            </div>

            {/* Host + Agent two-column pickers */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <BotHostPicker
                open={openMenu === "host"}
                onOpenChange={(next) => setOpenMenu(next ? "host" : null)}
                options={hostOptions}
                selectedKey={hostKey}
                onSelect={(key) => {
                  userEditedRef.current = true;
                  setHostKey(key);
                }}
                onManageHosts={onManageHosts}
                errorText={hostError}
                disabled={busy}
              />

              <BotAgentPicker
                open={openMenu === "agent"}
                onOpenChange={(next) => setOpenMenu(next ? "agent" : null)}
                harnesses={sessions.harnesses}
                allModels={allModels}
                useDefaultAgent={useDefaultAgent}
                selectedHarness={selectedHarness}
                selectedModel={selectedModel}
                effort={effort}
                fastMode={fastMode}
                access={access}
                disabled={busy}
                onSelectChatDefault={() => {
                  userEditedRef.current = true;
                  setUseDefaultAgent(true);
                  setSelectedHarness("");
                  setSelectedModel("");
                  setEffort("");
                  setFastMode(false);
                }}
                onSelectModel={(harness, modelId) => {
                  userEditedRef.current = true;
                  setUseDefaultAgent(false);
                  setSelectedHarness(harness);
                  setSelectedModel(modelId);
                  if (!supportsFastMode(harness, modelId)) {
                    setFastMode(false);
                  }
                }}
                onEffortChange={(nextEffort) => {
                  userEditedRef.current = true;
                  setEffort(nextEffort);
                }}
                onFastModeChange={(nextFast) => {
                  userEditedRef.current = true;
                  setFastMode(nextFast);
                }}
                onAccessChange={(nextAccess) => {
                  userEditedRef.current = true;
                  setAccess(nextAccess);
                }}
              />
            </div>

            {/* Link to a project pill */}
            <BotProjectPicker
              open={openMenu === "project"}
              onOpenChange={(next) => setOpenMenu(next ? "project" : null)}
              projects={sessions.projects}
              selectedPath={linkedProjectPath}
              onSelectPath={(path) => {
                userEditedRef.current = true;
                setLinkedProjectPath(path);
              }}
              onManageProjects={onManageProjects}
              disabled={busy}
            />

            {error && (
              <MachineHostError
                error={error}
                onRestarted={() => setError(null)}
                onFailed={setError}
                className="rounded-xl bg-destructive/10 px-3 py-2 text-xs"
              />
            )}
          </div>

          {/* Footer: Template + Create Ctrl ↵ */}
          <div className="relative flex shrink-0 items-center justify-end gap-2.5 pt-1">
            {moveStep && (
              <span className="mr-auto text-xs text-muted-foreground" role="status">
                {MOVE_STEP_LABELS[moveStep]}
              </span>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpenMenu(null);
                setTemplatesOpen(true);
              }}
              className="inline-flex h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-50"
              data-testid="new-bot-template-trigger"
            >
              <LayoutGrid className="size-4 text-muted-foreground" />
              <span>Template</span>
            </button>

            <button
              type="submit"
              disabled={!trimmedName || busy || Boolean(selectedHost.unavailable) || purposeTooLong}
              className={cn(
                "inline-flex h-9 items-center gap-2 rounded-lg px-4 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                !trimmedName || busy || Boolean(selectedHost.unavailable) || purposeTooLong
                  ? "cursor-not-allowed bg-foreground/25 text-background/60"
                  : "bg-foreground text-background hover:bg-foreground/90",
              )}
              data-testid="bots-hire-submit"
            >
              {busy && <ProcessingMark size={14} tone="current" decorative />}
              <span>Create</span>
              <kbd className="rounded border border-background/20 bg-background/10 px-1.5 py-0.5 font-mono text-2xs leading-none text-background/80">
                {isMac ? "⌘↵" : "Ctrl ↵"}
              </kbd>
            </button>
          </div>
        </form>
      </div>

      <BotTemplatesModal
        open={templatesOpen}
        templates={templates ?? []}
        selectedRoleId={roleTemplateId}
        onSelectTemplate={applyTemplate}
        onBlankBot={resetToBlankBot}
        onClose={() => setTemplatesOpen(false)}
      />
    </div>,
    document.body,
  );
}
