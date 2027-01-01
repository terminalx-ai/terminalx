import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { errorMessage } from "@/lib/api";
import { moveBot, type MoveStep } from "@/lib/botMove";
import { patchBotPrefs } from "@/lib/botPrefs";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import { useModels } from "@/lib/models";
import { bindingText } from "@/lib/shortcuts";
import { openBot, useSessionStore } from "@/lib/sessions";
import type { Bot, BotAccess, BotCreateOptions, BotRoleTemplate } from "@/types/bots";
import { BotAgentPicker } from "./BotAgentPicker";
import { BotHostPicker } from "./BotHostPicker";
import {
  defaultAvatarForRole,
  setBotAvatarConfig,
  type BotAvatarId,
} from "./BotMascotAvatar";
import { BotPicturePopover } from "./BotPicturePopover";
import { BotProjectPicker } from "./BotProjectPicker";
import { BotTemplatesModal } from "./BotTemplatesModal";
import { ACCESS_TIERS, startingRoleText, suggestRole, usualAccess } from "./botRoles";
import { buildBotHostOptions } from "./botHostOptions";
import { useCloudChoices, useMachineChoices } from "./useBotPlace";

type OpenMenu = null | "avatar" | "host" | "agent" | "project";

const BOT_NAME_MAX_LENGTH = 80;
const BOT_PURPOSE_MAX_LENGTH = 4000;
const PURPOSE_COUNTER_FROM = Math.floor(BOT_PURPOSE_MAX_LENGTH * 0.8);

/** How many roles are offered by name under the question; the rest are behind All roles. */
const ROLES_SHOWN = 4;

/** Arrow keys move the choice between the access levels, as in any radio group. */
function moveBetweenTiers(event: KeyboardEvent<HTMLElement>) {
  const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")];
  const at = radios.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next.focus();
  next.click();
}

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

export interface NewBotModalProps {
  open: boolean;
  initialRoleId?: string | null;
  onClose: () => void;
  onCreated?: (bot: Bot) => void;
  onManageHosts?: () => void;
  onManageProjects?: (projectPath?: string | null) => void;
}

/** Skip store subscriptions and host/model work while the modal is closed. */
export function NewBotModal(props: NewBotModalProps) {
  if (!props.open || typeof document === "undefined") return null;
  return <NewBotModalBody {...props} />;
}

function NewBotModalBody({
  open,
  initialRoleId = null,
  onClose,
  onCreated,
  onManageHosts,
  onManageProjects,
}: NewBotModalProps) {
  const botStore = useBotStore();
  const sessions = useSessionStore();
  const allModels = useModels();
  const cloudChoices = useCloudChoices();
  const machineChoices = useMachineChoices();

  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(botStore.templates);
  // The role it starts from: picked by the person, or suggested from what they typed. None until one of the two.
  const [roleId, setRoleId] = useState<string | null>(initialRoleId);
  const [roleFrom, setRoleFrom] = useState<"picked" | "suggested" | null>(initialRoleId ? "picked" : null);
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
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [templateReads, setTemplateReads] = useState(0);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [moveStep, setMoveStep] = useState<MoveStep | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [moreOpen, setMoreOpen] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);
  const purposeRef = useRef<HTMLTextAreaElement>(null);
  const userEditedRef = useRef(false);
  // What the person set themselves: a role suggested later leaves these alone.
  const ownRef = useRef({ name: false, picture: false, access: false });
  const wasOpenRef = useRef(false);
  const lastInitialRoleRef = useRef<string | null>(null);

  const role = templates?.find((template) => template.id === roleId) ?? null;
  const freeName = (title: string) => (botStore.bots.some((bot) => bot.name.trim().toLowerCase() === title.toLowerCase()) ? suggestFreeBotName(title, botStore.bots) : title);

  // Load templates when modal opens.
  useEffect(() => {
    if (!open) return;
    if (botStore.templates) {
      setTemplates(botStore.templates);
      return;
    }
    let live = true;
    setTemplatesError(null);
    loadBotTemplates().then(
      (list) => {
        if (live) setTemplates(list);
      },
      (cause) => {
        if (live) setTemplatesError(errorMessage(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [open, botStore.templates, templateReads]);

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
    ownRef.current = { name: false, picture: false, access: false };
    setRoleId(initialRoleId);
    setRoleFrom(initialRoleId ? "picked" : null);
    setMoreOpen(false);
    setAvatarId(initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi");
    setAvatarColor(null);
    setCustomImage(null);
    setName(picked ? freeName(picked.title) : "");
    setDescription(picked ? picked.description : "");
    setHostKey("local");
    setUseDefaultAgent(true);
    setSelectedHarness("");
    setSelectedModel("");
    setEffort("");
    setFastMode(false);
    setAccess(usualAccess(picked));
    setLinkedProjectPath(null);
    setOpenMenu(null);
    setTemplatesOpen(false);
    setSubmitted(false);
    setError(null);
    setBusy(false);
    setMoveStep(null);

    const id = window.setTimeout(() => (picked ? nameRef.current : purposeRef.current)?.focus(), 20);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialRoleId, botStore.templates, templates]);

  // If opened with an initialRoleId before templates loaded, hydrate once templates arrive
  // as long as the user hasn't edited the form yet.
  useEffect(() => {
    if (!open || !initialRoleId || userEditedRef.current || !templates?.length) return;
    const picked = templates.find((t) => t.id === initialRoleId);
    if (!picked) return;
    setAvatarId(defaultAvatarForRole(picked.id));
    setName((prev) => prev || freeName(picked.title));
    setDescription((prev) => prev || picked.description);
    setAccess(usualAccess(picked));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialRoleId, templates]);

  // Escape hierarchy: Templates modal (handled inside itself) -> open popover -> NewBotModal.
  useEffect(() => {
    if (!open || templatesOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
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
  const purposeMissing = submitted && !description.trim() && !role;
  const purposeTooLong = description.length > BOT_PURPOSE_MAX_LENGTH;

  /** What comes with a role, wherever the person has not said otherwise: its name, its picture and its access. */
  const takeRole = (next: BotRoleTemplate | null, from: "picked" | "suggested") => {
    setRoleId(next?.id ?? null);
    setRoleFrom(next ? from : null);
    if (!ownRef.current.name) setName(next ? freeName(next.title) : "");
    if (!ownRef.current.picture) setAvatarId(next ? defaultAvatarForRole(next.id) : "mochi");
    if (!ownRef.current.access) setAccess(usualAccess(next));
  };

  const applyTemplate = (template: BotRoleTemplate) => {
    userEditedRef.current = true;
    // Words of the person's own stay; a role's description gives way to the next one's.
    if (!description.trim() || description === role?.description) setDescription(template.description);
    takeRole(template, "picked");
    setTemplatesOpen(false);
    setOpenMenu(null);
    window.setTimeout(() => nameRef.current?.focus(), 20);
  };

  const resetToBlankBot = (initialPurpose?: string) => {
    userEditedRef.current = true;
    if (initialPurpose !== undefined) setDescription(initialPurpose);
    else if (description === role?.description) setDescription("");
    takeRole(null, "picked");
    setTemplatesOpen(false);
    setOpenMenu(null);
    window.setTimeout(() => purposeRef.current?.focus(), 20);
  };

  const describe = (next: string) => {
    userEditedRef.current = true;
    setDescription(next);
    if (roleFrom === "picked" && roleId) return;
    const suggestion = suggestRole(next, templates ?? []);
    if ((suggestion?.id ?? null) !== roleId) takeRole(suggestion, "suggested");
  };

  const handleSubmit = async () => {
    if (busy) return;
    setSubmitted(true);
    if (!trimmedName) {
      nameRef.current?.focus();
      return;
    }
    if (!description.trim() && !role) {
      purposeRef.current?.focus();
      return;
    }
    if (purposeTooLong) return;
    if (selectedHost.unavailable) {
      setMoreOpen(true);
      return;
    }

    setBusy(true);
    setError(null);
    setOpenMenu(null);
    setMoveStep(null);

    const chosenTemplateId = roleId ?? templates?.[0]?.id ?? "cto";
    const options: BotCreateOptions = { access };
    if (!useDefaultAgent && selectedHarness) options.harness = selectedHarness;
    if (!useDefaultAgent && selectedModel) options.model = selectedModel;
    if (effort) options.effort = effort;

    const roleText = startingRoleText({ name: trimmedName, words: description, role, project: linkedProject });
    if (roleText) options.roleText = roleText;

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
      className="pointer-events-auto fixed inset-0 z-(--z-dialog) flex items-center justify-center bg-(--scrim) p-4"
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
        className="relative flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden rounded-dialog bg-popover text-popover-foreground shadow-elevated hairline animate-dialog-in"
        data-testid="new-bot-modal"
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            event.preventDefault();
            void handleSubmit();
          }
        }}
      >
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
          data-testid="bots-hire-form"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 px-5 pt-4 pb-2">
            <h2 id="new-bot-modal-title" className="text-heading font-semibold text-foreground">New bot</h2>
            <Button variant="ghost" size="icon-sm" disabled={busy} onClick={onClose} aria-label="Close" data-testid="new-bot-modal-close"><X /></Button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pt-1 pb-4 scrollbar-thin">
            <div>
              <label htmlFor="new-bot-purpose" className="mb-1.5 block text-body font-medium text-foreground">What should it do?</label>
              <textarea
                ref={purposeRef}
                id="new-bot-purpose"
                value={description}
                disabled={busy}
                maxLength={BOT_PURPOSE_MAX_LENGTH}
                onChange={(event) => describe(event.target.value)}
                placeholder="Read every pull request for security problems and tell me what it finds"
                aria-invalid={purposeTooLong || purposeMissing || undefined}
                rows={3}
                className="tx-field block min-h-20 w-full resize-none rounded-lg bg-transparent px-3 py-2.5 text-body leading-relaxed text-foreground outline-none placeholder:text-faint disabled:opacity-60"
                data-testid="new-bot-description"
              />
              {purposeMissing && <p role="alert" className="mt-1.5 text-body text-destructive" data-testid="new-bot-purpose-error">Say what it should do, or start from a role.</p>}
              {description.length >= PURPOSE_COUNTER_FROM && (
                <p className={cn("mt-1 text-right text-support tabular-nums", purposeTooLong ? "text-destructive" : "text-faint")}>{description.length}/{BOT_PURPOSE_MAX_LENGTH}</p>
              )}
              <div className="mt-2 flex min-h-7 min-w-0 flex-wrap items-center gap-1.5">
                {role ? (
                  <span className="tx-unfold flex min-w-0 items-center gap-1 text-support text-muted-foreground" data-testid="new-bot-applied-template" data-from={roleFrom}>
                    <span className="min-w-0 truncate">{roleFrom === "suggested" ? "Sounds like a " : "Role: "}<span className="font-medium text-foreground">{role.title}</span></span>
                    <Button variant="ghost" size="icon-xs" disabled={busy} aria-label="Take the role off" onClick={() => resetToBlankBot()}><X /></Button>
                  </span>
                ) : templatesError && !templates ? (
                  <p role="alert" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 text-body text-destructive" data-testid="new-bot-roles-error">
                    <span className="min-w-0 break-words">The roles could not be read: {templatesError.replace(/[.\s]+$/, "")}. You can still say what it should do.</span>
                    <Button variant="ghost" size="xs" disabled={busy} onClick={() => setTemplateReads((count) => count + 1)}>Try again</Button>
                  </p>
                ) : (
                  <>
                    <span className="me-0.5 text-support text-muted-foreground">Or start from</span>
                    {(templates ?? []).slice(0, ROLES_SHOWN).map((template) => (
                      <Button key={template.id} variant="secondary" size="xs" disabled={busy} title={template.description} onClick={() => applyTemplate(template)} data-testid="new-bot-role" data-role={template.id}>{template.title}</Button>
                    ))}
                  </>
                )}
                {(templates || !templatesError) && <Button variant="ghost" size="xs" disabled={busy} onClick={() => { setOpenMenu(null); setTemplatesOpen(true); }} data-testid="new-bot-template-trigger">{role ? "Change role" : "All roles"}</Button>}
              </div>
            </div>

            <div>
              <label htmlFor="new-bot-name" className="mb-1.5 block text-body font-medium text-foreground">Name</label>
              <div className="flex items-center gap-3">
                <BotPicturePopover
                  open={openMenu === "avatar"}
                  onOpenChange={(next) => setOpenMenu(next ? "avatar" : null)}
                  avatarId={avatarId}
                  color={avatarColor}
                  customImage={customImage}
                  disabled={busy}
                  onAvatarChange={(next) => {
                    userEditedRef.current = true;
                    ownRef.current.picture = true;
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
                <input
                  ref={nameRef}
                  id="new-bot-name"
                  value={name}
                  maxLength={BOT_NAME_MAX_LENGTH}
                  disabled={busy}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    // Emptied again, the name goes back to following the role.
                    ownRef.current.name = event.target.value !== "";
                    setName(event.target.value);
                  }}
                  placeholder="What you will call it"
                  aria-invalid={Boolean(nameError) || undefined}
                  spellCheck={false}
                  autoComplete="off"
                  className="tx-field h-9 min-w-0 flex-1 rounded-lg bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint disabled:opacity-60"
                  data-testid="bots-hire-name"
                />
              </div>
              {(nameError || nameSuggestion) && (
                <p className="mt-1.5 flex flex-wrap items-center gap-2 text-body">
                  {nameError && <span role="alert" className="text-destructive" data-testid="new-bot-name-error">{nameError}</span>}
                  {nameSuggestion && (
                    <Button
                      variant="secondary"
                      size="xs"
                      className="max-w-full"
                      onClick={() => {
                        userEditedRef.current = true;
                        ownRef.current.name = true;
                        setName(nameSuggestion);
                      }}
                      data-testid="new-bot-name-suggestion"
                    >
                      <span className="truncate">Use {nameSuggestion}</span>
                    </Button>
                  )}
                </p>
              )}
            </div>

            <div>
              <p id="new-bot-access" className="mb-1 text-body font-medium text-foreground">What it may do without asking</p>
              <div role="radiogroup" aria-labelledby="new-bot-access" className="-mx-2 flex flex-col" onKeyDown={moveBetweenTiers}>
                {ACCESS_TIERS.map((tier) => {
                  const chosen = access === tier.value;
                  return (
                    <button
                      key={tier.value}
                      type="button"
                      role="radio"
                      aria-checked={chosen}
                      tabIndex={chosen ? 0 : -1}
                      disabled={busy}
                      onClick={() => {
                        userEditedRef.current = true;
                        ownRef.current.access = true;
                        setAccess(tier.value);
                      }}
                      className="tx-row-opens flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                      data-testid={`bots-hire-access-${tier.value}`}
                    >
                      <span aria-hidden className={cn("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border", chosen ? "border-foreground" : "border-muted-foreground/60")}>
                        {chosen && <span className="size-2 rounded-full bg-foreground" />}
                      </span>
                      <span className="min-w-0 text-body text-foreground">
                        {tier.title}
                        {role && usualAccess(role) === tier.value && <span className="text-support text-faint"> · usual for this role</span>}
                        <span className="block text-support text-muted-foreground">{tier.note}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <button
                type="button"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen(!moreOpen)}
                className="flex max-w-full items-center gap-1.5 rounded-lg pe-2 text-start text-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                data-testid="new-bot-more"
              >
                <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-faint transition-transform duration-150", moreOpen && "rotate-90")} />
                <span className="shrink-0 font-medium">Where it runs</span>
                {!moreOpen && <span className="min-w-0 truncate text-support text-muted-foreground">{selectedHost.label}, {useDefaultAgent || !selectedHarness ? "the default agent" : sessions.harnesses.find((harness) => harness.id === selectedHarness)?.name ?? selectedHarness}{linkedProject ? `, ${linkedProject.name}` : ""}</span>}
              </button>
              <FoldBody open={moreOpen} className="-mx-1 px-1">
                <div className="flex flex-col gap-3 pt-3 pb-1">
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
                        if (!supportsFastMode(harness, modelId)) setFastMode(false);
                      }}
                      onEffortChange={(nextEffort) => {
                        userEditedRef.current = true;
                        setEffort(nextEffort);
                      }}
                      onFastModeChange={(nextFast) => {
                        userEditedRef.current = true;
                        setFastMode(nextFast);
                      }}
                    />
                  </div>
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
                </div>
              </FoldBody>
            </div>

            {error && <MachineHostError error={error} onRestarted={() => setError(null)} onFailed={setError} />}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-3 border-t border-hairline px-5 py-3">
            {moveStep && <span className="mr-auto text-support text-muted-foreground" role="status">{MOVE_STEP_LABELS[moveStep]}</span>}
            <Button type="submit" busy={busy} title={bindingText("mod+enter")} className="min-w-0" data-testid="bots-hire-submit">
              <span className="max-w-60 truncate">{trimmedName ? `Hire ${trimmedName}` : "Hire bot"}</span>
            </Button>
          </div>
        </form>
      </div>

      <BotTemplatesModal
        open={templatesOpen}
        templates={templates ?? []}
        selectedRoleId={roleId}
        onSelectTemplate={applyTemplate}
        onBlankBot={resetToBlankBot}
        onClose={() => setTemplatesOpen(false)}
      />
    </div>,
    document.body,
  );
}
