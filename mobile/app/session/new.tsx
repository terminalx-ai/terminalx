import { typography } from "@mobile/ui/typography";
import { useEffect, useRef, useState } from "react";
import { Alert, Image, KeyboardAvoidingView, Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { File as ExpoFile } from "expo-file-system";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { useRouter } from "expo-router";
import {
  FileText,
  GitBranch,
  GitCommitVertical,
  GitPullRequest,
  Mic,
  Square,
  X,
} from "lucide-react-native";
import { AutoPrSheet, autoPrActive } from "@mobile/ui/composer/AutoPrSheet";
import type { AutoPrChoice, AutoPrView, AttachmentInput, NewSessionOptions, NewSessionProject } from "@mobile/data/host-api";
import { EFFORT_LABEL, PERMISSION_MODES } from "@terminalx/portable/agentSettings";
import {
  agentDefaults,
  ALLOWED_NEW_SESSION_IMAGE_TYPES,
  blocked,
  chooseModel,
  chooseStartTarget,
  estimatedBase64Bytes,
  initialChoices,
  MAX_NEW_SESSION_IMAGES,
  request,
  selectedStartTarget,
  validateInitialImages,
  type NewSessionChoices,
  type StartTarget,
} from "@mobile/data/new-session";
import { moveChoices } from "@mobile/data/machine-suggestion";
import { draftContent, draftIdFor, type DraftId } from "@mobile/data/draft-id";
import { useApp } from "@mobile/state/AppProvider";
import { agentsLine, type FleetMachine } from "@mobile/state/fleet";
import { hostWords } from "@mobile/state/host-words";
import { useSessionPlace } from "@mobile/state/session-place";
import { AccountChoices } from "@mobile/ui/AccountChoices";
import { clipboardImage } from "@mobile/ui/clipboard-image";
import { resolveImageAttachmentMeta } from "@mobile/ui/image-mime";
import { BranchPrPickerSheet, type StartTargetTab } from "@mobile/ui/lifecycle/BranchPrPickerSheet";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { MachineGlyph } from "@mobile/ui/DeviceMenu";
import { ProjectGlyph } from "@mobile/ui/ProjectGlyph";
import { AgentMark } from "@mobile/ui/AgentMark";
import { MenuSheet, type MenuItem } from "@mobile/ui/page";
import { PickRow } from "@mobile/ui/PickRow";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { useDictation } from "@mobile/ui/useDictation";
import { Waveform } from "@mobile/ui/Waveform";
import { addPasteImageListener, type PastedImage } from "../../modules/paste-image";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface StartedSession { sessionId: string; tabId: string; hostId: string; title: string }

/** The rows of the form that open a sheet of choices. */
type NewSessionPick = "machine" | "project" | "workspace" | "start" | "agent" | "model" | "effort" | "permissions";

interface InitialAttachmentItem extends AttachmentInput {
  id: string;
  uri: string;
  size: number;
  kind: "image" | "file";
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function splitAttachments(items: readonly InitialAttachmentItem[]): {
  images: AttachmentInput[];
  attachments: AttachmentInput[];
} {
  const images: AttachmentInput[] = [];
  const attachments: AttachmentInput[] = [];
  for (const item of items) {
    const payload: AttachmentInput = {
      mediaType: item.mediaType,
      data: item.data,
      ...(item.name ? { name: item.name } : {}),
    };
    if (item.kind === "image") images.push(payload);
    else attachments.push(payload);
  }
  return { images, attachments };
}

function projectHasGitTargets(project: NewSessionProject | null): boolean {
  if (!project?.git) return false;
  return Boolean(project.defaultBranch || project.branches?.length || project.openPrs?.length);
}

/** A mode by the name every screen gives it; an older computer sends its own words for one. */
const modeWords = (mode: { id: string; label: string } | undefined) => PERMISSION_MODES.find((known) => known.id === mode?.id)?.label ?? mode?.label ?? "";

/** What a machine says of itself where one is chosen: how busy it is, or why it cannot be. */
function machineDetail(entry: FleetMachine, suggested: boolean): string {
  const { machine, connected, vitals } = entry;
  if (!connected) return machine.connectBlocked || machine.tone === "offline" ? machine.state : "Not connected";
  return [
    suggested ? "Suggested" : null,
    agentsLine(entry),
    vitals?.cpu != null ? `CPU ${Math.round(vitals.cpu)}%` : null,
    vitals?.memory != null ? `memory ${Math.round(vitals.memory)}%` : null,
  ].filter(Boolean).join(" · ");
}

/**
 * Start a session on the Mac, opened over the page that asked for it. What it should do comes first; where it runs
 * and with what are rows under it, already set to what was used last, each opening its choices.
 */
export default function NewSessionScreen() {
  const router = useRouter();
  return <NewSessionForm onStarted={(params) => router.replace({ pathname: "/session/[sessionId]", params: { ...params } })} />;
}

/**
 * Start a session on the Mac, with the choices its new-session view offers.
 * `title` is a tab's own large title; `onStarted` opens the session.
 */
export function NewSessionForm({ title, onStarted }: { title?: string; onStarted(session: StartedSession): void }) {
  const app = useApp();
  const place = useSessionPlace();
  const { api, choose, connected, hostId, settle } = place;
  const several = place.machines.length > 0;
  const machineOf = place.machines.find(({ machine }) => machine.id === hostId);
  const name = machineOf?.machine.name;
  const words = hostWords(place.host?.platform);
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [options, setOptions] = useState<NewSessionOptions | null | undefined>(undefined);
  // The machine the options are of. While another's are read, the form stays as it is: the person may be writing in it.
  const [optionsOf, setOptionsOf] = useState<string | null>(null);
  const last = useRef<{ hostId: string | null; options: NewSessionOptions } | null>(null);
  const [choices, setChoices] = useState<NewSessionChoices | null>(null);
  const [lifecycleSupported, setLifecycleSupported] = useState(false);
  const [loadingProjectTargets, setLoadingProjectTargets] = useState(false);
  const [pick, setPick] = useState<NewSessionPick | null>(null);
  const [pickerTab, setPickerTab] = useState<StartTargetTab | null>(null);
  const [attachedItems, setAttachedItems] = useState<InitialAttachmentItem[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // The id this draft is started under (#675): a retry after a lost reply finds the first session.
  const draftId = useRef<DraftId | null>(null);
  const loadedProjectTargets = useRef<Set<string>>(new Set());
  const messageFocused = useRef(false);
  const beforeDictation = useRef("");

  // OS speech-to-Text Dictation (`useDictation` + `Waveform`) directly on the New Session form (PRO-629).
  const dictation = useDictation((said) => {
    setChoices((prev) => {
      if (!prev) return prev;
      const prefix = beforeDictation.current.trimEnd();
      return { ...prev, text: prefix ? `${prefix} ${said}` : said };
    });
  });

  useEffect(() => {
    let current = true;
    if (!connected) return;
    loadedProjectTargets.current.clear();
    // With other machines to go to, what is on the form stays while this one is read, or read again.
    if (!last.current || !several) setOptions(undefined);
    setError(null);

    const checkLifecycle = async (): Promise<boolean> => {
      try {
        if (typeof api.hasSessionLifecycle === "function") {
          return await api.hasSessionLifecycle();
        }
        if (typeof api.features === "function") {
          return (await api.features()).sessionLifecycle === 1;
        }
      } catch {
        // Older host or partial test mock
      }
      return false;
    };

    // A machine that cannot take the session does not take the form: it goes back to the one it was on.
    const goBack = (why: string): boolean => {
      const before = last.current;
      if (!before?.hostId || before.hostId === hostId) return false;
      setMoveError(`${name ?? "That machine"} ${why}`);
      choose(before.hostId);
      return true;
    };

    void Promise.all([api.newSessionOptions(), checkLifecycle()])
      .then(([value, hasLifecycle]) => {
        if (!current) return;
        if (!value && goBack("does not start sessions for this phone yet. Update TerminalX there.")) return;
        setLifecycleSupported(hasLifecycle);
        setOptions(value);
        setOptionsOf(hostId);
        if (!value) return;
        const before = last.current;
        last.current = { hostId, options: value };
        setChoices((previous) => !previous ? initialChoices(value) : before && before.hostId !== hostId ? moveChoices(previous, before.options, value) : previous);
      })
      .catch((cause: unknown) => {
        if (current && !goBack("did not say what it has. Try again.")) {
          setOptions(null);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });

    return () => { current = false; };
  }, [api, choose, connected, hostId, loadAttempt, name, several]);

  const selectedProjectId = choices?.where && "projectId" in choices.where ? choices.where.projectId : null;
  // Auto PR for the session about to start: how its project has it, with what was switched here on top.
  const [autoPrRead, setAutoPrRead] = useState<{ of: string; view: AutoPrView | null } | null>(null);
  const [autoPrChoice, setAutoPrChoice] = useState<AutoPrChoice>({});
  const [autoPrOpen, setAutoPrOpen] = useState(false);
  const inWorktree = !!choices?.where && "projectId" in choices.where && choices.where.useWorktree;
  const autoPrOf = `${hostId}:${selectedProjectId}:${inWorktree}`;
  useEffect(() => {
    let current = true;
    if (selectedProjectId && connected && optionsOf === hostId && typeof api?.autoPrForNew === "function") {
      void api.autoPrForNew(selectedProjectId, inWorktree).then((view) => { if (current) setAutoPrRead({ of: autoPrOf, view }); }, () => undefined);
    }
    return () => { current = false; };
  }, [api, autoPrOf, connected, hostId, inWorktree, optionsOf, selectedProjectId]);
  // What was read for another place says nothing of this one.
  const autoPrStands = autoPrRead?.of === autoPrOf ? autoPrRead.view : null;
  const autoPrView = autoPrStands && { ...autoPrStands, ...autoPrChoice, ...(autoPrStands.mergeLocked ? { autoMerge: autoPrStands.autoMerge } : {}) };

  const selectedProject = selectedProjectId && options
    ? options.projects.find((candidate) => candidate.id === selectedProjectId) ?? null
    : null;

  // Fetch project-scoped branches & open PRs when a git project is selected on a `sessionLifecycle` host.
  useEffect(() => {
    if (!lifecycleSupported || !selectedProject?.git || !selectedProjectId || !connected || optionsOf !== hostId) return;
    if (loadedProjectTargets.current.has(selectedProjectId)) return;
    if (selectedProject.branches !== undefined || selectedProject.openPrs !== undefined) {
      loadedProjectTargets.current.add(selectedProjectId);
      return;
    }
    let current = true;
    loadedProjectTargets.current.add(selectedProjectId);
    setLoadingProjectTargets(true);
    void api
      .newSessionOptions(selectedProjectId)
      .then((detailed) => {
        if (!current || !detailed) return;
        const freshProject = detailed.projects.find((candidate) => candidate.id === selectedProjectId);
        if (!freshProject) return;
        setOptions((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            projects: prev.projects.map((candidate) =>
              candidate.id === selectedProjectId
                ? {
                    ...candidate,
                    defaultBranch: freshProject.defaultBranch ?? candidate.defaultBranch,
                    branches: freshProject.branches ?? candidate.branches,
                    openPrs: freshProject.openPrs ?? candidate.openPrs,
                  }
                : candidate,
            ),
          };
        });
      })
      .catch(() => {
        // Allow retry if project switch happens later
        loadedProjectTargets.current.delete(selectedProjectId);
      })
      .finally(() => {
        if (current) setLoadingProjectTargets(false);
      });
    return () => { current = false; };
  }, [api, connected, hostId, lifecycleSupported, optionsOf, selectedProject?.branches, selectedProject?.git, selectedProject?.openPrs, selectedProjectId]);

  const applyAttachments = (nextItems: InitialAttachmentItem[], preserveError: string | null = null): boolean => {
    const { images, attachments } = splitAttachments(nextItems);
    const validationError = validateInitialImages(images, attachments);
    if (validationError) {
      setAttachmentError(validationError);
      return false;
    }
    setAttachmentError(preserveError);
    setAttachedItems(nextItems);
    setChoices((prev) => (prev ? { ...prev, images, attachments } : prev));
    return true;
  };

  const addAssets = async (
    assets: { uri: string; name: string; mimeType?: string | null; size?: number | null; base64?: string | null; id: string }[],
  ) => {
    let nextItems = [...attachedItems];
    let batchError: string | null = null;
    for (const asset of assets) {
      const mediaType = asset.mimeType?.toLowerCase() || "application/octet-stream";
      let data = asset.base64 ?? "";
      if (!data && asset.uri) {
        try {
          data = await new ExpoFile(asset.uri).base64();
        } catch {
          batchError ??= `Could not read "${asset.name}".`;
          continue;
        }
      }
      data = data.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
      const { mediaType: effectiveMediaType, name: effectiveName } = resolveImageAttachmentMeta(data, mediaType, asset.name);
      const isAllowedImage = ALLOWED_NEW_SESSION_IMAGE_TYPES.has(effectiveMediaType);
      const item: InitialAttachmentItem = {
        id: asset.id,
        uri: asset.uri || (isAllowedImage && data ? `data:${effectiveMediaType};base64,${data}` : ""),
        name: effectiveName,
        mediaType: effectiveMediaType,
        data,
        size: estimatedBase64Bytes(data) || asset.size || 0,
        kind: isAllowedImage ? "image" : "file",
      };
      const candidate = [...nextItems, item];
      const { images, attachments } = splitAttachments(candidate);
      const validationError = validateInitialImages(images, attachments);
      if (validationError) {
        batchError ??= validationError;
        if (candidate.length > MAX_NEW_SESSION_IMAGES) break;
        continue;
      }
      nextItems = candidate;
    }
    if (nextItems.length !== attachedItems.length) {
      applyAttachments(nextItems, batchError);
    } else if (batchError) {
      setAttachmentError(batchError);
    }
  };

  const addAssetsRef = useRef(addAssets);
  addAssetsRef.current = addAssets;

  // Support native iOS keyboard image paste when the First message field is focused.
  useEffect(() => {
    const onPasted = (image: PastedImage) => {
      if (!messageFocused.current) return;
      const uri = image.uri ?? (image.data ? `data:image/jpeg;base64,${image.data}` : "");
      if (!uri && !image.data) return;
      void addAssetsRef.current([
        {
          id: `paste:${Date.now()}`,
          uri,
          name: "Pasted image.jpg",
          mimeType: "image/jpeg",
          size: null,
          base64: image.data ?? null,
        },
      ]);
    };
    return addPasteImageListener(onPasted);
  }, []);

  if (!connected && !(several && options && choices)) return <Screen title={title}><EmptyState title={`Connect to ${words.your}`} detail={`New sessions start on ${words.the}, over the encrypted connection.`} /></Screen>;
  if (options === undefined) return <Screen title={title}><EmptyState title="Loading" detail={`Reading projects and agents from ${words.your}.`} busy /></Screen>;
  if (options === null || !choices) {
    return (
      <Screen title={title}>
        <EmptyState
          title={error ? "Could not load projects" : `Not available on ${words.this}`}
          detail={error ?? `Update TerminalX on ${words.this} to start sessions from your phone.`}
        />
        {error ? <Button label="Try again" kind="secondary" onPress={() => setLoadAttempt((n) => n + 1)} /> : null}
      </Screen>
    );
  }

  const agent = options.agents.find((candidate) => candidate.id === choices.agent) ?? null;
  const model = agent?.models.find((candidate) => candidate.id === choices.model) ?? null;
  const where = choices.where;
  const project = selectedProject;
  const startTarget = selectedStartTarget(choices);
  const showStartTarget = Boolean(
    project?.git &&
      where &&
      "projectId" in where &&
      where.useWorktree &&
      (lifecycleSupported || projectHasGitTargets(project)),
  );
  const moving = optionsOf !== hostId;
  const reason = blocked(choices, options);
  const change = (patch: Partial<NewSessionChoices>) => setChoices((prev) => (prev ? { ...prev, ...patch } : prev));

  const selectWhere = (nextWhere: NewSessionChoices["where"]) => {
    settle();
    setChoices((prev) => {
      if (!prev) return prev;
      return chooseStartTarget({ ...prev, where: nextWhere }, { kind: "default" });
    });
  };

  const selectStartTarget = (target: StartTarget) => {
    settle();
    setChoices((prev) => (prev ? chooseStartTarget(prev, target) : prev));
  };

  const pickPhotoLibrary = async () => {
    setAttachmentError(null);
    try {
      const remaining = Math.max(1, MAX_NEW_SESSION_IMAGES - attachedItems.length);
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        selectionLimit: remaining,
        quality: 0.7,
        base64: true,
      });
      if (result.canceled) return;
      await addAssets(
        result.assets.map((asset, index) => ({
          id: `lib:${asset.assetId ?? asset.uri}:${Date.now()}:${index}`,
          uri: asset.uri,
          name: asset.fileName?.replace(/\.(heic|heif|png)$/i, ".jpg") ?? `Photo ${attachedItems.length + index + 1}.jpg`,
          // With `base64` the picker hands back JPEG data, whatever the original was; `addAssets` also sniffs magic bytes.
          mimeType: asset.base64 ? "image/jpeg" : (asset.mimeType && ALLOWED_NEW_SESSION_IMAGE_TYPES.has(asset.mimeType.toLowerCase()) ? asset.mimeType : "image/jpeg"),
          size: null,
          base64: asset.base64,
        })),
      );
    } catch {
      setAttachmentError("This photo could not be attached. Please try another one.");
    }
  };

  const takePhoto = async () => {
    setAttachmentError(null);
    try {
      if (typeof ImagePicker.requestCameraPermissionsAsync === "function") {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          setAttachmentError("Allow camera access for TerminalX in Settings to take a photo.");
          return;
        }
      }
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ["images"],
        quality: 0.7,
        base64: true,
      });
      if (result.canceled) return;
      await addAssets(
        result.assets.map((asset, index) => ({
          id: `cam:${asset.assetId ?? asset.uri}:${Date.now()}:${index}`,
          uri: asset.uri,
          name: asset.fileName?.replace(/\.(heic|heif|png)$/i, ".jpg") ?? `Camera photo ${attachedItems.length + index + 1}.jpg`,
          // With `base64` the picker hands back JPEG data, whatever the original was; `addAssets` also sniffs magic bytes.
          mimeType: asset.base64 ? "image/jpeg" : (asset.mimeType && ALLOWED_NEW_SESSION_IMAGE_TYPES.has(asset.mimeType.toLowerCase()) ? asset.mimeType : "image/jpeg"),
          size: null,
          base64: asset.base64,
        })),
      );
    } catch {
      setAttachmentError("Could not capture a photo right now.");
    }
  };

  const pickFiles = async () => {
    setAttachmentError(null);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        multiple: true,
        copyToCacheDirectory: true,
        base64: true,
      });
      if (result.canceled) return;
      await addAssets(
        result.assets.map((asset, index) => ({
          id: `file:${asset.uri}:${asset.lastModified ?? Date.now()}:${index}`,
          uri: asset.uri,
          name: asset.name,
          mimeType: asset.mimeType,
          size: asset.size,
          base64: (asset as { base64?: string | null }).base64 ?? null,
        })),
      );
    } catch {
      setAttachmentError("This file could not be attached. Please try another file.");
    }
  };

  const pasteClipboard = async () => {
    setAttachmentError(null);
    try {
      const data = await clipboardImage();
      if (!data) {
        setAttachmentError("There is no image on the clipboard to paste.");
        return;
      }
      await addAssets([
        {
          id: `clip:${Date.now()}`,
          uri: `data:image/jpeg;base64,${data}`,
          name: "Pasted image.jpg",
          mimeType: "image/jpeg",
          size: null,
          base64: data,
        },
      ]);
    } catch {
      setAttachmentError("The image on the clipboard could not be pasted.");
    }
  };

  const removeAttachment = (id: string) => {
    const nextItems = attachedItems.filter((item) => item.id !== id);
    applyAttachments(nextItems);
  };

  const beginDictation = async () => {
    beforeDictation.current = choices.text;
    await dictation.start();
  };

  const cancelDictation = () => {
    dictation.cancel();
    change({ text: beforeDictation.current });
  };

  const start = async () => {
    if (reason || busy || moving || !connected) return;
    settle();
    if (dictation.listening) dictation.stop();
    setBusy(true);
    setError(null);
    const content = draftContent(
      "agent",
      JSON.stringify([
        hostId,
        choices.where,
        choices.agent,
        choices.model,
        choices.effort,
        choices.mode,
        choices.account ?? null,
        choices.baseRef ?? null,
        choices.checkoutBranch ?? null,
        choices.checkoutPr ?? null,
        choices.title,
        choices.text,
        autoPrView && !autoPrView.unavailable ? autoPrChoice : null,
      ]),
      attachedItems.map((item) => item.id),
    );
    draftId.current = draftIdFor(draftId.current, content);
    try {
      const result = await api.createSession({ ...request(choices, options), ...(autoPrView && !autoPrView.unavailable ? { autoPr: autoPrChoice } : {}) }, draftId.current.id);
      if (!result.created) { setError(result.message); return; }
      draftId.current = null;
      // A session's page talks to the machine in use: the phone goes to this one before it opens it.
      if (place.host && hostId !== app.activeHost?.id && !(await app.connectHost(place.host))) {
        // It has what was written: left on the form, a second press would start it again.
        applyAttachments([]);
        setChoices((previous) => previous && { ...previous, title: "", text: "" });
        setError(`The session started on ${name}, but the phone could not switch to it. Open it from Sessions.`);
        return;
      }
      void app.refreshSessions();
      if (result.sendError) Alert.alert("First message not sent", result.sendError);
      onStarted({ sessionId: result.sessionId, tabId: result.tabId, hostId: hostId ?? "", title: result.title });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const startTargetLabel = (() => {
    if (startTarget.kind === "pr") {
      const matched = project?.openPrs?.find((pr) => pr.number === startTarget.checkoutPr);
      return matched ? `PR #${matched.number} · ${matched.title}` : `Checkout PR #${startTarget.checkoutPr}`;
    }
    if (startTarget.kind === "branch") {
      return startTarget.checkoutBranch ?? "An existing branch";
    }
    if (startTarget.kind === "baseRef") {
      return startTarget.baseRef ?? "Another base";
    }
    return project?.defaultBranch ?? "The default branch";
  })();

  const startButtonLabel = startTarget.kind === "pr" ? `Start session on PR #${startTarget.checkoutPr}` : "Start session";

  const accentSoft = palette.selected;
  const accentBorder = palette.border;

  const where1 = where && "projectId" in where ? where : null;
  const starting = choices.where && "projectId" in choices.where && choices.where.useWorktree;
  const modeName = modeWords(options.modes.find((mode) => mode.id === choices.mode));
  // One sheet at a time, each the choices of the row that opened it.
  const sheets: Record<NewSessionPick, { title: string; items: MenuItem[] }> = {
    machine: {
      title: "Machine",
      items: place.machines.map((entry): MenuItem => ({
        id: entry.machine.id,
        label: entry.machine.name,
        detail: machineDetail(entry, entry.machine.id === place.suggestedId),
        disabled: !entry.connected,
        selected: entry.machine.id === hostId,
        icon: (color) => <MachineGlyph icon={entry.machine.icon} color={color} size={18} />,
        onPress: () => { setMoveError(null); choose(entry.machine.id); },
      })),
    },
    project: {
      title: "Project",
      items: [
        ...options.projects.map((candidate): MenuItem => ({
          id: candidate.id,
          label: candidate.name,
          detail: candidate.git ? undefined : "Folder",
          selected: project?.id === candidate.id,
          icon: () => <ProjectGlyph project={candidate} />,
          onPress: () => selectWhere({ projectId: candidate.id, useWorktree: candidate.git }),
        })),
        { id: "quick", label: "Quick chat", detail: "No project", selected: !!where && "quick" in where, onPress: () => selectWhere({ quick: true }) },
      ],
    },
    workspace: {
      title: "Works in",
      items: where1 ? [
        { id: "worktree", label: "New worktree", detail: "A branch of its own", selected: where1.useWorktree, onPress: () => selectWhere({ ...where1, useWorktree: true }) },
        { id: "main", label: "On the checkout", detail: "Works in the project's folder", selected: !where1.useWorktree, onPress: () => selectWhere({ ...where1, useWorktree: false }) },
      ] : [],
    },
    start: {
      title: "Starts from",
      items: [
        { id: "default", testID: "reset-start-target", label: "The default branch", selected: startTarget.kind === "default", onPress: () => selectStartTarget({ kind: "default" }) },
        { id: "base", testID: "pick-base-ref", label: "Another base", detail: "A new branch from a branch, tag or commit", selected: startTarget.kind === "baseRef", icon: (color) => <GitCommitVertical size={18} color={color} />, onPress: () => setPickerTab("baseRef") },
        { id: "branch", testID: "pick-existing-branch", label: "An existing branch", detail: "Continues on it", selected: startTarget.kind === "branch", icon: (color) => <GitBranch size={18} color={color} />, onPress: () => setPickerTab("branch") },
        { id: "pr", testID: "pick-checkout-pr", label: "A pull request", detail: "Continues on its branch", selected: startTarget.kind === "pr", icon: (color) => <GitPullRequest size={18} color={color} />, onPress: () => setPickerTab("pr") },
      ],
    },
    agent: {
      title: "Agent",
      items: options.agents.map((candidate) => ({
        id: candidate.id,
        label: candidate.name,
        detail: candidate.available ? undefined : `Not installed · ${candidate.installHint || "install it with its setup guide"}`,
        disabled: !candidate.available,
        selected: candidate.id === choices.agent,
        icon: (color) => <AgentMark id={candidate.id} size={18} color={color} />,
        onPress: () => { settle(); change(agentDefaults(candidate)); },
      })),
    },
    model: {
      title: "Model",
      items: (agent?.models ?? []).map((candidate) => ({ id: candidate.id, label: candidate.label, selected: candidate.id === choices.model, onPress: () => { settle(); if (agent) setChoices(chooseModel(choices, agent, candidate.id)); } })),
    },
    effort: {
      title: "Effort",
      items: (model?.efforts ?? []).map((effort) => ({ id: effort, label: EFFORT_LABEL[effort] ?? effort, selected: effort === choices.effort, onPress: () => { settle(); change({ effort }); } })),
    },
    permissions: {
      title: "Permissions",
      items: options.modes.map((mode) => ({ id: mode.id, label: modeWords(mode), detail: PERMISSION_MODES.find((known) => known.id === mode.id)?.hint, selected: mode.id === choices.mode, onPress: () => { settle(); change({ mode: mode.id }); } })),
    },
  };

  return (
    <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()} keyboardVerticalOffset={title ? 0 : insets.top + 44}>
      <Screen title={title}>
        <Card style={styles.block}>
          <TextInput
            accessibilityLabel="First message"
            value={choices.text}
            onFocus={() => { messageFocused.current = true; }}
            onBlur={() => { messageFocused.current = false; }}
            onChangeText={(text) => {
              if (dictation.error) dictation.clearError();
              change({ text });
            }}
            placeholder={dictation.listening ? "Listening…" : "What should the agent do?"}
            placeholderTextColor={palette.faint}
            multiline
            style={[styles.input, styles.message, { color: palette.ink }]}
          />

          <TextInput
            accessibilityLabel="Session title"
            value={choices.title}
            onChangeText={(nextTitle) => change({ title: nextTitle })}
            placeholder="Name it (optional)"
            placeholderTextColor={palette.faint}
            style={[styles.input, { color: palette.ink }]}
          />

          {/* Attached initial photos & files strip (PRO-629, 29.04) */}
          {attachedItems.length > 0 ? (
            <View testID="initial-attachments-strip" style={styles.attachmentsStrip}>
              {attachedItems.map((item) => (
                <View
                  key={item.id}
                  testID={`attachment-chip-${item.id}`}
                  style={[styles.attachmentChip]}
                >
                  {item.kind === "image" && item.uri ? (
                    <Image source={{ uri: item.uri }} accessibilityLabel={item.name ?? "Attached photo"} style={styles.attachmentThumb} />
                  ) : (
                    <View style={[styles.attachmentIconBox, { backgroundColor: accentSoft }]}>
                      <FileText size={15} color={palette.accent} />
                    </View>
                  )}
                  <View style={styles.attachmentCopy}>
                    <Text numberOfLines={1} style={[styles.attachmentName, item.kind === "file" && styles.mono, { color: palette.ink }]}>
                      {item.name || "Attachment"}
                    </Text>
                    <Text style={[styles.attachmentSize, { color: palette.faint }]}>
                      {formatAttachmentBytes(item.size)}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${item.name || "attachment"}`}
                    hitSlop={8}
                    onPress={() => removeAttachment(item.id)}
                    style={[styles.removeChip, { backgroundColor: palette.selected }]}
                  >
                    <X size={11} color={palette.muted} />
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}

          {attachmentError ? (
            <Text accessibilityRole="alert" style={[styles.detail, { color: palette.danger }]}>
              {attachmentError}
            </Text>
          ) : null}
          {dictation.error ? (
            <View
              testID="new-session-dictation-error"
              accessibilityRole="alert"
              style={[
                styles.dictationErrorRow,
                {
                  backgroundColor: paletteTint(palette.danger, "1a") ?? palette.raised,
                  borderColor: paletteTint(palette.danger, "4d") ?? palette.border,
                },
              ]}
            >
              <Text accessibilityLiveRegion="polite" style={[styles.flex, styles.detail, { color: palette.danger }]}>
                {dictation.error}
              </Text>
              {/settings|microphone|permission/i.test(dictation.error) ? (
                <Pressable hitSlop={5}
                  testID="new-session-dictation-settings"
                  accessibilityRole="button"
                  accessibilityLabel="Open Settings"
                  onPress={() => { if (typeof Linking?.openSettings === "function") void Linking.openSettings(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Settings</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dismiss dictation error"
                hitSlop={8}
                onPress={dictation.clearError}
              >
                <X size={14} color={palette.muted} />
              </Pressable>
            </View>
          ) : null}

          {/* Initial Attachments & Live OS Dictation Bar (PRO-629 / PRO-642 · 42.02b) */}
          {dictation.listening ? (
            <View testID="new-session-dictation-bar" style={[styles.toolbar, { borderTopColor: palette.border }]}>
              <Pressable hitSlop={5}
                accessibilityRole="button"
                accessibilityLabel="Cancel dictation"
                onPress={cancelDictation}
                style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: "transparent" }]}
              >
                <X size={16} color={palette.ink} />
              </Pressable>
              <View style={styles.liveDictationBadge}>
                <View style={[styles.liveDictationDot, { backgroundColor: palette.danger }]} />
                <Text style={[styles.liveDictationText, { color: palette.danger }]}>Listening</Text>
              </View>
              <Waveform levels={dictation.levels} height={26} />
              <Pressable hitSlop={5}
                accessibilityRole="button"
                accessibilityLabel="Stop dictation"
                onPress={dictation.stop}
                style={[styles.toolBtn, { backgroundColor: accentSoft, borderColor: accentBorder }]}
              >
                <Square size={13} color={palette.accent} fill={palette.accent} />
                <Text style={[styles.toolLabel, { color: palette.accent }]}>Stop</Text>
              </Pressable>
            </View>
          ) : (
            <View testID="new-session-composer-bar" style={[styles.toolbar, { borderTopColor: palette.border }]}>
              <View style={styles.attachButtons}>
                <Pressable hitSlop={5}
                  testID="attach-photo-library"
                  accessibilityRole="button"
                  accessibilityLabel="Photo library"
                  disabled={busy}
                  onPress={() => { void pickPhotoLibrary(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: "transparent" }]}
                >
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Photo</Text>
                </Pressable>
                <Pressable hitSlop={5}
                  testID="attach-take-photo"
                  accessibilityRole="button"
                  accessibilityLabel="Take photo"
                  disabled={busy}
                  onPress={() => { void takePhoto(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: "transparent" }]}
                >
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Camera</Text>
                </Pressable>
                <Pressable hitSlop={5}
                  testID="attach-choose-file"
                  accessibilityRole="button"
                  accessibilityLabel="Choose file"
                  disabled={busy}
                  onPress={() => { void pickFiles(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: "transparent" }]}
                >
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>File</Text>
                </Pressable>
                <Pressable hitSlop={5}
                  testID="attach-paste-image"
                  accessibilityRole="button"
                  accessibilityLabel="Paste image"
                  disabled={busy}
                  onPress={() => { void pasteClipboard(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: "transparent" }]}
                >
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Paste</Text>
                </Pressable>
              </View>
              {dictation.available ? (
                <Pressable hitSlop={5}
                  testID="new-session-dictate"
                  accessibilityRole="button"
                  accessibilityLabel="Dictate"
                  disabled={busy}
                  onPress={() => { void beginDictation(); }}
                  style={[styles.dictatePill, { backgroundColor: accentSoft, borderColor: "transparent" }]}
                >
                  <Mic size={16} color={palette.ink} />
                </Pressable>
              ) : null}
            </View>
          )}
        </Card>

        <Card>
          {machineOf ? <PickRow first testID="new-session-machine" label="Machine" value={!connected ? `${name} · not connected` : hostId === place.suggestedId ? `${name} · suggested` : name ?? ""} bad={!connected} onPress={() => setPick("machine")} /> : null}
          <PickRow first={!machineOf} testID="new-session-project" label="Project" value={project?.name ?? "Quick chat"} onPress={() => setPick("project")} />
          {project?.git && where1 ? <PickRow testID="new-session-workspace" label="Works in" value={where1.useWorktree ? "New worktree" : "On the checkout"} onPress={() => setPick("workspace")} /> : null}
          {showStartTarget && project && starting ? <PickRow testID="start-target-toggle" label="Starts from" value={startTargetLabel} onPress={() => setPick("start")} /> : null}
          {autoPrView && project?.git ? <PickRow testID="new-session-auto-pr" label="Auto PR" value={autoPrActive(autoPrView) ? "On" : "Off"} onPress={() => setAutoPrOpen(true)} /> : null}
        </Card>
        {moveError ? <Text accessibilityRole="alert" style={[styles.detail, styles.note, { color: palette.danger }]}>{moveError}</Text> : null}
        <AutoPrSheet visible={autoPrOpen} view={autoPrView} canChange from="firstCommit" onChange={(set) => { settle(); setAutoPrChoice((was) => ({ ...was, ...set })); }} onClose={() => setAutoPrOpen(false)} />

        <Card>
          <PickRow first testID="new-session-agent" label="Agent" value={agent?.name ?? "Choose"} onPress={() => setPick("agent")} />
          {agent?.models.length ? <PickRow testID="new-session-model" label="Model" value={model?.label ?? "Default"} onPress={() => setPick("model")} /> : null}
          {agent?.effort && model?.efforts.length ? <PickRow testID="new-session-effort" label="Effort" value={choices.effort ? EFFORT_LABEL[choices.effort] ?? choices.effort : "Default"} onPress={() => setPick("effort")} /> : null}
          {agent?.permissionModes !== false ? <PickRow testID="new-session-permissions" label="Permission mode" value={modeName} onPress={() => setPick("permissions")} /> : null}
        </Card>
        <AccountChoices agent={agent} choices={choices} onChange={(patch) => { settle(); change(patch); }} />
        {agent?.id === "codex" && options.nativeCodex ? (
          <Text style={[styles.detail, styles.note, { color: palette.muted }]}>
            Native Codex is on for {words.this}: unless you choose Ask every time, the session connects to Codex directly.
          </Text>
        ) : null}
        <MenuSheet testID="new-session-pick" visible={pick !== null} title={pick ? sheets[pick].title : ""} groups={pick ? [{ id: pick, items: sheets[pick].items }] : []} onClose={() => setPick(null)} />

        {error ? <Text accessibilityRole="alert" style={[styles.detail, styles.note, { color: palette.danger }]}>{error}</Text> : null}
        <Button label={startButtonLabel} busy={busy} disabled={!!reason || moving || !connected} onPress={() => void start()} />
        {reason && choices.text.trim() ? <Text style={[styles.detail, styles.note, { color: palette.muted }]}>{reason}</Text> : null}
      </Screen>

      {/* Branch / PR Picker Modal Sheet */}
      {project ? (
        <BranchPrPickerSheet
          visible={pickerTab !== null}
          projectName={project.name}
          defaultBranch={project.defaultBranch}
          branches={project.branches ?? []}
          openPrs={project.openPrs ?? []}
          selected={startTarget}
          initialTab={pickerTab ?? undefined}
          loading={loadingProjectTargets}
          onSelect={selectStartTarget}
          onClose={() => setPickerTab(null)}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  block: { padding: 12, gap: 10 },
  detail: { ...typography.support },
  note: { paddingHorizontal: 4 },
  input: { minHeight: 40, paddingHorizontal: 2, fontSize: 16 },
  message: { minHeight: 112, paddingTop: 6, textAlignVertical: "top" },
  attachmentsStrip: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  attachmentChip: { flexDirection: "row",
    alignItems: "center",
    gap: 8,
    maxWidth: "100%" },
  attachmentThumb: { width: 32, height: 32, borderRadius: 8 },
  attachmentIconBox: { width: 32, height: 32, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  attachmentCopy: { maxWidth: 130, gap: 1 },
  attachmentName: { ...typography.support, fontWeight: "600" },
  attachmentSize: { ...typography.support, fontVariant: ["tabular-nums"] },
  mono: { fontFamily: MONO },
  removeChip: { width: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  attachButtons: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  toolBtn: {
    minHeight: 34,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  toolLabel: { ...typography.body, fontWeight: "500" },
  dictatePill: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dictationErrorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  liveDictationBadge: { flexDirection: "row", alignItems: "center", gap: 5 },
  liveDictationDot: { width: 7, height: 7, borderRadius: 3.5 },
  liveDictationText: { ...typography.support, fontWeight: "600" },
});
