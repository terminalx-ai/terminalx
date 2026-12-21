import { useEffect, useMemo, useRef, useState, type ClipboardEvent } from "react";
import {
  CalendarClock,
  CircleAlert,
  LayoutGrid,
  Loader2,
  X,
} from "@/icons";
import { openNewCloudWorkspace } from "@/components/cloud/NewCloudWorkspaceDialog";
import { AddMachineDialog } from "@/components/machines/AddMachineDialog";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { OpenSshHostDialog } from "@/components/machines/OpenSshHostDialog";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/lib/account";
import { errorMessage } from "@/lib/api";
import { moveBot, type MoveStep } from "@/lib/botMove";
import { patchBotPrefs } from "@/lib/botPrefs";
import { createBot, loadBotTemplates, useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import { useModels } from "@/lib/models";
import { isMac } from "@/lib/platform";
import { openBot, useSessionStore } from "@/lib/sessions";
import {
  machinePlace,
  type Bot,
  type BotCreateOptions,
  type BotRoleTemplate,
} from "@/types/bots";
import { BotAgentPicker, type BotAgentValue } from "./BotAgentPicker";
import { BotHostPicker, type AddHostAction } from "./BotHostPicker";
import {
  avatarTintColor,
  defaultAvatarForRole,
  readAvatarImageFile,
  setBotAvatarChoice,
  type BotAvatarChoice,
} from "./BotMascotAvatar";
import { BotPicturePopover } from "./BotPicturePopover";
import { BotProjectPicker } from "./BotProjectPicker";
import { BotTemplatesModal } from "./BotTemplatesModal";
import { useBotCreateHosts } from "./botHostOptions";

type OpenMenu = null | "avatar" | "host" | "agent" | "project";

const BOT_NAME_MAX_LENGTH = 80;
const BOT_PURPOSE_MAX_LENGTH = 1000;
const PURPOSE_COUNTER_FROM = Math.floor(BOT_PURPOSE_MAX_LENGTH * 0.8);

function freeBotName(baseName: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  const trimmed = baseName.trim() || "Bot";
  if (!taken.has(trimmed.toLowerCase())) return trimmed;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${trimmed} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${trimmed} ${Date.now() % 1000}`;
}

function isNameTakenError(message: string): boolean {
  return /already exists|name.*taken|duplicate.*name/i.test(message);
}

function moveStepLabel(step: MoveStep, hostLabel: string): string {
  switch (step) {
    case "connecting":
      return `Connecting to ${hostLabel}…`;
    case "reading":
      return "Preparing bot…";
    case "sending":
      return `Transferring to ${hostLabel}…`;
    case "settling":
      return "Finishing setup…";
    default:
      return "Creating…";
  }
}

export function NewBotModal({
  open,
  initialRoleId = null,
  onClose,
  onCreated,
  onManageHosts,
  onManageProjects,
}: {
  open: boolean;
  initialRoleId?: string | null;
  onClose: () => void;
  onCreated?: (bot: Bot) => void;
  onManageHosts?: () => void;
  onManageProjects?: () => void;
  onOpenTemplatesPage?: (roleId?: string) => void;
}) {
  const botStore = useBotStore();
  const sessions = useSessionStore();
  const account = useAccount();
  const allModels = useModels();
  const hostOptions = useBotCreateHosts();

  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(botStore.templates);
  const [roleTemplateId, setRoleTemplateId] = useState<string>(initialRoleId ?? "cto");
  const [appliedTemplateId, setAppliedTemplateId] = useState<string | null>(initialRoleId);
  const [avatar, setAvatar] = useState<BotAvatarChoice>(() => ({
    avatarId: initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi",
    bgColor: null,
    customImage: null,
  }));
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [hostKey, setHostKey] = useState<string>("local");
  const [agentValue, setAgentValue] = useState<BotAgentValue>({
    useDefault: true,
    harness: "",
    model: "",
    effort: "",
    fastMode: false,
    access: "full",
  });
  const [linkedProjectPath, setLinkedProjectPath] = useState<string | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [templatesModalOpen, setTemplatesModalOpen] = useState(false);
  const [addHostDialog, setAddHostDialog] = useState<null | "ssh" | "machine">(null);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<null | {
    label: string;
    run: () => void;
  }>(null);
  const [submitted, setSubmitted] = useState(false);
  const [nameTakenError, setNameTakenError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(false);
  const prevInitialRoleRef = useRef<string | null>(initialRoleId);
  const userEditedRef = useRef(false);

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

  // Reset form state only when opening or when initialRoleId explicitly changes.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    const roleChanged = prevInitialRoleRef.current !== initialRoleId;
    if (!justOpened && !roleChanged) return;

    wasOpenRef.current = true;
    prevInitialRoleRef.current = initialRoleId;
    userEditedRef.current = false;

    const picked = initialRoleId
      ? templates?.find((t) => t.id === initialRoleId) ?? null
      : null;
    setRoleTemplateId(initialRoleId ?? templates?.[0]?.id ?? "cto");
    setAppliedTemplateId(initialRoleId);
    setAvatar({
      avatarId: initialRoleId ? defaultAvatarForRole(initialRoleId) : "mochi",
      bgColor: null,
      customImage: null,
    });
    setName(picked ? picked.title : "");
    setDescription(picked ? picked.description : "");
    setHostKey("local");
    setAgentValue({
      useDefault: true,
      harness: "",
      model: "",
      effort: "",
      fastMode: false,
      access: picked?.recommendedAccess ?? "full",
    });
    setLinkedProjectPath(null);
    setOpenMenu(null);
    setTemplatesModalOpen(false);
    setAddHostDialog(null);
    setPendingLeaveAction(null);
    setSubmitted(false);
    setNameTakenError(null);
    setError(null);
    setBusy(false);
    setBusyLabel(null);
    const id = window.setTimeout(() => nameRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, initialRoleId, templates]);

  // If templates finish loading after opening with an initialRoleId and user hasn't typed yet, hydrate once.
  useEffect(() => {
    if (!open || !initialRoleId || !templates || userEditedRef.current) return;
    const picked = templates.find((t) => t.id === initialRoleId);
    if (!picked) return;
    setName((cur) => (cur ? cur : picked.title));
    setDescription((cur) => (cur ? cur : picked.description));
    setAgentValue((cur) => ({
      ...cur,
      access: picked.recommendedAccess ?? cur.access,
    }));
  }, [open, initialRoleId, templates]);

  // Close on Escape (first close any open popover, then leave prompt, then modal).
  useEffect(() => {
    if (!open || templatesModalOpen || addHostDialog) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (openMenu) setOpenMenu(null);
      else if (pendingLeaveAction) setPendingLeaveAction(null);
      else if (!busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, openMenu, templatesModalOpen, addHostDialog, pendingLeaveAction, busy, onClose]);

  // Close popovers on outside click inside modal.
  useEffect(() => {
    if (!open || !openMenu) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest("[data-new-bot-popover]") ||
        target?.closest("[data-new-bot-trigger]")
      ) {
        return;
      }
      setOpenMenu(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [open, openMenu]);

  const selectedHost = hostOptions.find((h) => h.key === hostKey) ?? hostOptions[0]!;
  const linkedProject = sessions.projects.find((p) => p.path === linkedProjectPath) ?? null;
  const activeTemplate = useMemo(
    () => (appliedTemplateId ? templates?.find((t) => t.id === appliedTemplateId) ?? null : null),
    [appliedTemplateId, templates],
  );

  const trimmedName = name.trim();
  const existingNames = useMemo(() => botStore.bots.map((b) => b.name), [botStore.bots]);
  const localDuplicate = useMemo(
    () =>
      Boolean(
        trimmedName &&
          existingNames.some((existing) => existing.trim().toLowerCase() === trimmedName.toLowerCase()),
      ),
    [trimmedName, existingNames],
  );
  const suggestedName = useMemo(
    () => (localDuplicate || nameTakenError ? freeBotName(trimmedName, existingNames) : null),
    [localDuplicate, nameTakenError, trimmedName, existingNames],
  );

  const nameError =
    nameTakenError ??
    (submitted && !trimmedName
      ? "Add a name"
      : localDuplicate
        ? `A bot named "${trimmedName}" already exists.`
        : null);

  const purposeTooLong = description.length > BOT_PURPOSE_MAX_LENGTH;
  const hostBlocked = !selectedHost.available;

  const hasUnsavedDraft =
    Boolean(trimmedName) ||
    Boolean(description.trim()) ||
    hostKey !== "local" ||
    !agentValue.useDefault ||
    Boolean(linkedProjectPath) ||
    Boolean(avatar.customImage) ||
    Boolean(avatar.bgColor);

  const requestLeave = (label: string, run: () => void) => {
    if (busy) return;
    if (!hasUnsavedDraft) {
      onClose();
      run();
      return;
    }
    setPendingLeaveAction({ label, run });
  };

  const applyTemplate = (template: BotRoleTemplate) => {
    userEditedRef.current = true;
    setRoleTemplateId(template.id);
    setAppliedTemplateId(template.id);
    setAvatar((cur) => ({
      ...cur,
      avatarId: defaultAvatarForRole(template.id),
      customImage: null,
    }));
    setName(freeBotName(template.title, existingNames));
    setDescription(template.description);
    setAgentValue((cur) => ({
      ...cur,
      access: template.recommendedAccess ?? "full",
    }));
    setNameTakenError(null);
    setTemplatesModalOpen(false);
    window.setTimeout(() => nameRef.current?.focus(), 20);
  };

  const clearTemplate = () => {
    setAppliedTemplateId(null);
    setRoleTemplateId(templates?.[0]?.id ?? "cto");
  };

  const handleAddHost = (action: AddHostAction) => {
    if (action === "ssh") {
      setAddHostDialog("ssh");
    } else if (action === "machine") {
      setAddHostDialog("machine");
    } else if (action === "cloud") {
      openNewCloudWorkspace(true);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (busy) return;
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          void readAvatarImageFile(file)
            .then((dataUrl) => {
              userEditedRef.current = true;
              setAvatar((cur) => ({ ...cur, customImage: dataUrl }));
            })
            .catch(() => {});
          return;
        }
      }
    }
  };

  const handleSubmit = async () => {
    if (busy) return;
    setSubmitted(true);
    setError(null);
    setNameTakenError(null);

    if (!trimmedName || localDuplicate || purposeTooLong || hostBlocked) {
      if (!trimmedName || localDuplicate) nameRef.current?.focus();
      return;
    }

    setBusy(true);
    setBusyLabel("Creating…");
    const chosenTemplateId = roleTemplateId || templates?.[0]?.id || "cto";
    const options: BotCreateOptions = { access: agentValue.access };
    if (!agentValue.useDefault && agentValue.harness) options.harness = agentValue.harness;
    if (!agentValue.useDefault && agentValue.model) options.model = agentValue.model;
    if (agentValue.effort) options.effort = agentValue.effort;

    const desc = description.trim();
    const projectLine = linkedProject
      ? `\n\n## Linked project\n\n- ${linkedProject.name} (\`${linkedProject.path}\`)\n`
      : "";
    if (desc || projectLine) {
      options.roleText = `# ${trimmedName}\n\n## What you do\n\n${desc || "Act as an autonomous teammate."}${projectLine}\n`;
    }

    try {
      let created = await createBot(chosenTemplateId, trimmedName, options);
      setBotAvatarChoice(created.id, avatar);
      if (linkedProjectPath || agentValue.fastMode) {
        patchBotPrefs(created.id, {
          ...(linkedProjectPath ? { boundProject: linkedProjectPath } : {}),
          ...(agentValue.fastMode ? { fastMode: true } : {}),
        });
      }

      if (selectedHost.place.kind !== "thisMac") {
        setBusyLabel(`Connecting to ${selectedHost.label}…`);
        try {
          const moved = await moveBot(created, selectedHost.place, (step) => {
            setBusyLabel(moveStepLabel(step, selectedHost.label));
          });
          created = moved.bot;
        } catch (moveCause) {
          setError(
            `${created.name} was created locally, but could not be placed on ${selectedHost.label}: ${errorMessage(moveCause)}`,
          );
          setBusy(false);
          setBusyLabel(null);
          return;
        }
      }

      onClose();
      if (onCreated) onCreated(created);
      else openBot(created.id);
    } catch (cause) {
      const msg = errorMessage(cause);
      if (isNameTakenError(msg)) {
        setNameTakenError(msg);
        nameRef.current?.focus();
      } else {
        setError(msg);
      }
      setBusy(false);
      setBusyLabel(null);
    }
  };

  if (!open) return null;

  const bandColor = avatarTintColor(avatar);
  const showTemplateButton = !activeTemplate;
  const showCloudAdd = account.status.state === "signed-in";

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !busy) onClose();
        }}
        data-testid="new-bot-modal-backdrop"
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-bot-modal-title"
          onPaste={handlePaste}
          className="relative w-full max-w-[540px] rounded-2xl border border-hairline-strong bg-background shadow-elevated"
          data-testid="new-bot-modal"
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void handleSubmit();
            }
          }}
        >
          {/* Dynamic top sheen tinted by the chosen bot avatar */}
          <div
            aria-hidden
            style={{
              background: `linear-gradient(180deg, color-mix(in srgb, ${bandColor} 22%, transparent), transparent)`,
            }}
            className="pointer-events-none absolute inset-x-0 top-0 h-24 rounded-t-2xl"
          />

          <form
            className="relative flex flex-col gap-4 px-5 pb-5 pt-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
            data-testid="bots-hire-form"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2">
              <h2 id="new-bot-modal-title" className="text-sm font-semibold text-foreground">
                New bot
              </h2>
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

            {/* Unsaved draft confirmation when leaving for Settings */}
            {pendingLeaveAction && (
              <div
                role="alertdialog"
                aria-label="Leave new bot?"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-2.5 text-xs"
                data-testid="new-bot-leave-confirm"
              >
                <span className="min-w-0 flex-1 text-foreground">
                  Discard this draft and open {pendingLeaveAction.label}?
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setPendingLeaveAction(null)}
                  >
                    Keep editing
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      const action = pendingLeaveAction.run;
                      setPendingLeaveAction(null);
                      onClose();
                      action();
                    }}
                    data-testid="new-bot-leave-discard"
                  >
                    Discard &amp; open
                  </Button>
                </div>
              </div>
            )}

            {/* Avatar + Large Inline Name */}
            <div className="flex items-center gap-4 pt-1">
              <BotPicturePopover
                value={avatar}
                open={openMenu === "avatar"}
                disabled={busy}
                onOpenChange={(next) => setOpenMenu(next ? "avatar" : null)}
                onChange={(next) => {
                  userEditedRef.current = true;
                  setAvatar(next);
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
                    setNameTakenError(null);
                  }}
                  placeholder="Name"
                  aria-label="Bot name"
                  aria-invalid={Boolean(nameError) || undefined}
                  spellCheck={false}
                  autoComplete="off"
                  className={cn(
                    "w-full min-w-0 rounded-lg bg-transparent text-2xl font-semibold tracking-tight text-foreground outline-none placeholder:text-muted-foreground/65",
                    nameError && "px-2 ring-1 ring-destructive",
                  )}
                  data-testid="bots-hire-name"
                />
                {nameError && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <p
                      role="alert"
                      className="inline-flex items-center gap-1 text-xs text-destructive"
                      data-testid="new-bot-name-error"
                    >
                      <CircleAlert className="size-3.5 shrink-0" />
                      <span>{nameError}</span>
                    </p>
                    {suggestedName && (
                      <button
                        type="button"
                        onClick={() => {
                          userEditedRef.current = true;
                          setName(suggestedName);
                          setNameTakenError(null);
                          nameRef.current?.focus();
                        }}
                        className="inline-flex h-6 items-center rounded-md border border-hairline-strong bg-well px-2 text-2xs font-medium text-foreground transition-colors hover:bg-surface-hover"
                        data-testid="new-bot-name-suggestion"
                      >
                        Use {suggestedName}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Description textarea */}
            <div>
              <textarea
                value={description}
                disabled={busy}
                onChange={(event) => {
                  userEditedRef.current = true;
                  setDescription(event.target.value);
                }}
                placeholder="Who it is and what it does"
                aria-label="Who it is and what it does"
                aria-invalid={purposeTooLong || undefined}
                rows={4}
                maxLength={BOT_PURPOSE_MAX_LENGTH + 50}
                className={cn(
                  "min-h-[116px] w-full resize-none rounded-xl border bg-well/60 px-3.5 py-3 text-sm leading-relaxed text-foreground outline-none transition-colors placeholder:text-muted-foreground/65 focus:border-ring/60 disabled:opacity-60",
                  purposeTooLong ? "border-destructive" : "border-hairline-strong",
                )}
                data-testid="new-bot-description"
              />
              {purposeTooLong ? (
                <p role="alert" className="mt-1 text-xs text-destructive">
                  Too long · {description.length}/{BOT_PURPOSE_MAX_LENGTH}
                </p>
              ) : description.length >= PURPOSE_COUNTER_FROM ? (
                <p className="mt-1 text-right text-2xs tabular-nums text-muted-foreground">
                  {description.length}/{BOT_PURPOSE_MAX_LENGTH}
                </p>
              ) : null}
            </div>

            {/* Host + Agent two-column pickers */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <BotHostPicker
                options={hostOptions}
                selectedKey={hostKey}
                open={openMenu === "host"}
                disabled={busy}
                invalid={submitted && hostBlocked}
                showCloudAdd={showCloudAdd}
                onOpenChange={(next) => setOpenMenu(next ? "host" : null)}
                onSelect={(key) => {
                  userEditedRef.current = true;
                  setHostKey(key);
                }}
                onAddHost={handleAddHost}
                onManageHosts={
                  onManageHosts
                    ? () => requestLeave("Manage hosts", onManageHosts)
                    : undefined
                }
              />

              <BotAgentPicker
                value={agentValue}
                harnesses={sessions.harnesses}
                allModels={allModels}
                open={openMenu === "agent"}
                disabled={busy}
                onOpenChange={(next) => setOpenMenu(next ? "agent" : null)}
                onChange={(next) => {
                  userEditedRef.current = true;
                  setAgentValue(next);
                }}
              />
            </div>

            {/* Link to a project pill */}
            <BotProjectPicker
              projects={sessions.projects}
              selectedPath={linkedProjectPath}
              open={openMenu === "project"}
              disabled={busy}
              onOpenChange={(next) => setOpenMenu(next ? "project" : null)}
              onSelect={(path) => {
                userEditedRef.current = true;
                setLinkedProjectPath(path);
              }}
              onManageProjects={
                onManageProjects
                  ? () => requestLeave("Manage projects", onManageProjects)
                  : undefined
              }
            />

            {/* Applied template summary strip */}
            {activeTemplate && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-card/55 px-3.5 py-2.5 text-xs"
                data-testid="new-bot-template-summary"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium text-foreground">
                    Template: {activeTemplate.title}
                  </span>
                  {activeTemplate.duties.length > 0 && (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <CalendarClock className="size-3" />
                      {activeTemplate.duties.length === 1
                        ? "1 built-in duty"
                        : `${activeTemplate.duties.length} built-in duties`}
                    </span>
                  )}
                  {activeTemplate.skills.length > 0 && (
                    <span className="text-muted-foreground">
                      · {activeTemplate.skills.length} skill
                      {activeTemplate.skills.length === 1 ? "" : "s"}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setTemplatesModalOpen(true)}
                    className="rounded-md px-1.5 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  >
                    Change
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={clearTemplate}
                    aria-label="Clear template"
                    className="rounded-md p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>
            )}

            {error && (
              <MachineHostError
                error={error}
                onRestarted={() => setError(null)}
                onFailed={setError}
                className="rounded-xl bg-destructive/10 px-3 py-2 text-xs"
              />
            )}

            {/* Footer: Template + Create Ctrl ↵ */}
            <div className="relative flex items-center justify-end gap-2.5 pt-2">
              {showTemplateButton && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setOpenMenu(null);
                    setTemplatesModalOpen(true);
                  }}
                  className="inline-flex h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-50"
                  data-testid="new-bot-template-trigger"
                >
                  <LayoutGrid className="size-4 text-muted-foreground" />
                  <span>Template</span>
                </button>
              )}

              <button
                type="submit"
                disabled={busy}
                className={cn(
                  "inline-flex h-9 items-center gap-2 rounded-lg px-4 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                  busy || !trimmedName || localDuplicate || hostBlocked
                    ? "bg-foreground/25 text-background/70"
                    : "bg-foreground text-background hover:bg-foreground/90",
                  busy && "cursor-wait",
                )}
                data-testid="bots-hire-submit"
              >
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                <span>{busy ? (busyLabel ?? "Creating…") : "Create"}</span>
                {!busy && (
                  <kbd className="rounded border border-background/20 bg-background/10 px-1.5 py-0.5 font-mono text-2xs leading-none text-background/80">
                    {isMac ? "⌘↵" : "Ctrl ↵"}
                  </kbd>
                )}
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Full Bot Templates Browser Modal */}
      <BotTemplatesModal
        open={templatesModalOpen}
        templates={templates ?? []}
        selectedId={appliedTemplateId ?? roleTemplateId}
        onClose={() => setTemplatesModalOpen(false)}
        onUseTemplate={applyTemplate}
        onBlankBot={() => {
          clearTemplate();
          setTemplatesModalOpen(false);
          window.setTimeout(() => nameRef.current?.focus(), 20);
        }}
      />

      {/* Add SSH Host dialog launched directly from Host -> Add host -> Add SSH host */}
      <OpenSshHostDialog
        open={addHostDialog === "ssh"}
        onOpenChange={(next) => {
          if (!next) setAddHostDialog(null);
        }}
        onPaired={(machine) => {
          setAddHostDialog(null);
          setHostKey(machinePlace(machine.machineId).key);
        }}
      />

      {/* Add Remote Machine dialog launched directly from Host -> Add host -> Add remote machine */}
      <AddMachineDialog
        open={addHostDialog === "machine"}
        onOpenChange={(next) => {
          if (!next) setAddHostDialog(null);
        }}
        onPaired={(machine) => {
          setAddHostDialog(null);
          setHostKey(machinePlace(machine.machineId).key);
        }}
      />
    </>
  );
}
