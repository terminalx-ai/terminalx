import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Image, KeyboardAvoidingView, Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { File as ExpoFile } from "expo-file-system";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { useRouter } from "expo-router";
import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  FileText,
  GitBranch,
  GitCommitVertical,
  GitPullRequest,
  ImagePlus,
  Mic,
  Paperclip,
  Square,
  X,
  GitPullRequestCreate,
} from "lucide-react-native";
import { AutoPrSheet, autoPrActive, autoPrLabel } from "@mobile/ui/composer/AutoPrSheet";
import type { AutoPrChoice, AutoPrView, AttachmentInput, NewSessionOptions, NewSessionProject } from "@mobile/data/host-api";
import { autoPrPromise } from "@terminalx/portable/pipelineSummary";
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
import { draftContent, draftIdFor, type DraftId } from "@mobile/data/draft-id";
import { useApp } from "@mobile/state/AppProvider";
import { useHostWords } from "@mobile/state/host-words";
import { AccountChoices } from "@mobile/ui/AccountChoices";
import { clipboardImage } from "@mobile/ui/clipboard-image";
import { resolveImageAttachmentMeta } from "@mobile/ui/image-mime";
import { BranchPrPickerSheet, type StartTargetTab } from "@mobile/ui/lifecycle/BranchPrPickerSheet";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { ProjectGlyph } from "@mobile/ui/ProjectGlyph";
import { Button, Card, EmptyState, Screen, SectionTitle } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { useDictation } from "@mobile/ui/useDictation";
import { Waveform } from "@mobile/ui/Waveform";
import { addPasteImageListener, type PastedImage } from "../../modules/paste-image";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface StartedSession { sessionId: string; tabId: string; hostId: string; title: string }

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

/** Start a session on the Mac, opened over the page that asked for it. */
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
  const words = useHostWords();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [options, setOptions] = useState<NewSessionOptions | null | undefined>(undefined);
  const [choices, setChoices] = useState<NewSessionChoices | null>(null);
  const [lifecycleSupported, setLifecycleSupported] = useState(false);
  const [loadingProjectTargets, setLoadingProjectTargets] = useState(false);
  const [startTargetExpanded, setStartTargetExpanded] = useState(false);
  const [pickerTab, setPickerTab] = useState<StartTargetTab | null>(null);
  const [attachedItems, setAttachedItems] = useState<InitialAttachmentItem[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // The id this draft is started under (#675): a retry after a lost reply finds the first session.
  const draftId = useRef<DraftId | null>(null);
  const loadedProjectTargets = useRef<Set<string>>(new Set());
  const messageFocused = useRef(false);
  const beforeDictation = useRef("");

  // OS Speech-to-Text Dictation (`useDictation` + `Waveform`) directly on the New Session form (PRO-629).
  const dictation = useDictation((said) => {
    setChoices((prev) => {
      if (!prev) return prev;
      const prefix = beforeDictation.current.trimEnd();
      return { ...prev, text: prefix ? `${prefix} ${said}` : said };
    });
  });

  useEffect(() => {
    let current = true;
    if (app.connectionStage !== "connected") return;
    loadedProjectTargets.current.clear();
    setOptions(undefined);
    setError(null);

    const checkLifecycle = async (): Promise<boolean> => {
      try {
        if (typeof app.api.hasSessionLifecycle === "function") {
          return await app.api.hasSessionLifecycle();
        }
        if (typeof app.api.features === "function") {
          return (await app.api.features()).sessionLifecycle === 1;
        }
      } catch {
        // Older host or partial test mock
      }
      return false;
    };

    void Promise.all([app.api.newSessionOptions(), checkLifecycle()])
      .then(([value, hasLifecycle]) => {
        if (!current) return;
        setLifecycleSupported(hasLifecycle);
        setOptions(value);
        if (value) setChoices((previous) => previous ?? initialChoices(value));
      })
      .catch((cause: unknown) => {
        if (current) {
          setOptions(null);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });

    return () => { current = false; };
  }, [app.api, app.connectionStage, loadAttempt]);

  const selectedProjectId = choices?.where && "projectId" in choices.where ? choices.where.projectId : null;
  // Auto PR for the session about to start: how its project has it, with what was switched here on top.
  const [autoPrRead, setAutoPrRead] = useState<{ of: string; view: AutoPrView | null } | null>(null);
  const [autoPrChoice, setAutoPrChoice] = useState<AutoPrChoice>({});
  const [autoPrOpen, setAutoPrOpen] = useState(false);
  const inWorktree = !!choices?.where && "projectId" in choices.where && choices.where.useWorktree;
  const autoPrOf = `${selectedProjectId}:${inWorktree}`;
  useEffect(() => {
    let current = true;
    if (selectedProjectId && app.connectionStage === "connected" && typeof app.api?.autoPrForNew === "function") {
      void app.api.autoPrForNew(selectedProjectId, inWorktree).then((view) => { if (current) setAutoPrRead({ of: autoPrOf, view }); }, () => undefined);
    }
    return () => { current = false; };
  }, [app.api, app.connectionStage, autoPrOf, inWorktree, selectedProjectId]);
  // What was read for another place says nothing of this one.
  const autoPrStands = autoPrRead?.of === autoPrOf ? autoPrRead.view : null;
  const autoPrView = autoPrStands && { ...autoPrStands, ...autoPrChoice, ...(autoPrStands.mergeLocked ? { autoMerge: autoPrStands.autoMerge } : {}) };

  const selectedProject = selectedProjectId && options
    ? options.projects.find((candidate) => candidate.id === selectedProjectId) ?? null
    : null;

  // Fetch project-scoped branches & open PRs when a git project is selected on a `sessionLifecycle` host.
  useEffect(() => {
    if (!lifecycleSupported || !selectedProject?.git || !selectedProjectId || app.connectionStage !== "connected") return;
    if (loadedProjectTargets.current.has(selectedProjectId)) return;
    if (selectedProject.branches !== undefined || selectedProject.openPrs !== undefined) {
      loadedProjectTargets.current.add(selectedProjectId);
      return;
    }
    let current = true;
    loadedProjectTargets.current.add(selectedProjectId);
    setLoadingProjectTargets(true);
    void app.api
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
  }, [app.api, app.connectionStage, lifecycleSupported, selectedProject?.branches, selectedProject?.git, selectedProject?.openPrs, selectedProjectId]);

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

  if (app.connectionStage !== "connected") return <Screen title={title}><EmptyState title={`Connect to ${words.your}`} detail={`New sessions start on ${words.the}, over the encrypted connection.`} /></Screen>;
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
  const reason = blocked(choices, options);
  const change = (patch: Partial<NewSessionChoices>) => setChoices((prev) => (prev ? { ...prev, ...patch } : prev));

  const selectWhere = (nextWhere: NewSessionChoices["where"]) => {
    setChoices((prev) => {
      if (!prev) return prev;
      return chooseStartTarget({ ...prev, where: nextWhere }, { kind: "default" });
    });
  };

  const selectStartTarget = (target: StartTarget) => {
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
    if (reason || busy) return;
    if (dictation.listening) dictation.stop();
    setBusy(true);
    setError(null);
    const content = draftContent(
      "agent",
      JSON.stringify([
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
      const result = await app.api.createSession({ ...request(choices, options), ...(autoPrView && !autoPrView.unavailable ? { autoPr: autoPrChoice } : {}) }, draftId.current.id);
      if (!result.created) { setError(result.message); return; }
      draftId.current = null;
      void app.refreshSessions();
      if (result.sendError) Alert.alert("First message not sent", result.sendError);
      onStarted({ sessionId: result.sessionId, tabId: result.tabId, hostId: app.activeHost?.id ?? "", title: result.title });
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
      return `Branch: ${startTarget.checkoutBranch}`;
    }
    if (startTarget.kind === "baseRef") {
      return `Base ref: ${startTarget.baseRef}`;
    }
    return project?.defaultBranch ? `New worktree from ${project.defaultBranch}` : "New worktree from default branch";
  })();

  const startTargetDetail = (() => {
    if (startTarget.kind === "pr") return "Checks out pull request into a new worktree";
    if (startTarget.kind === "branch") return "Checks out existing branch into a new worktree";
    if (startTarget.kind === "baseRef") return "Branches a new worktree from this ref";
    return "Tap to choose base ref, existing branch, or open PR";
  })();

  const startButtonLabel = busy
    ? "Starting…"
    : startTarget.kind === "pr"
      ? `Start session on PR #${startTarget.checkoutPr}`
      : "Start session";

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.selected;
  const accentBorder = paletteTint(palette.accent, "57") ?? palette.border;

  const choice = (key: string, label: string, selected: boolean, onPress: () => void, detail?: string, disabled?: boolean, leading?: ReactNode) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={detail}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.choice, { backgroundColor: selected ? palette.selected : palette.raised, opacity: disabled ? 0.5 : 1 }]}
    >
      {leading}
      <View style={styles.flex}>
        <Text style={[styles.choiceLabel, { color: palette.ink }]}>{label}</Text>
        {detail ? <Text style={[styles.detail, { color: palette.muted }]}>{detail}</Text> : null}
      </View>
      {selected ? <Check size={17} color={palette.accent} /> : null}
    </Pressable>
  );

  return (
    <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()} keyboardVerticalOffset={title ? 0 : insets.top + 44}>
      <Screen title={title}>
        <SectionTitle>Where</SectionTitle>
        <Card style={styles.group}>
          {options.projects.map((candidate) =>
            choice(
              candidate.id,
              candidate.name,
              project?.id === candidate.id,
              () => selectWhere({ projectId: candidate.id, useWorktree: candidate.git }),
              candidate.git ? undefined : "Folder",
              undefined,
              <ProjectGlyph project={candidate} />,
            ),
          )}
          {choice("quick", "Quick chat", !!where && "quick" in where, () => selectWhere({ quick: true }), "No project")}
        </Card>
        {project?.git && where && "projectId" in where ? (
          <Card style={styles.group}>
            {choice("worktree", "New worktree", where.useWorktree, () => selectWhere({ ...where, useWorktree: true }), "A branch of its own")}
            {choice("main", "On the checkout", !where.useWorktree, () => selectWhere({ ...where, useWorktree: false }), "Works in the project's folder")}
          </Card>
        ) : null}
        {autoPrView && project?.git ? (
          <Card style={styles.group}>
            <Pressable testID="new-session-auto-pr" accessibilityRole="button" accessibilityLabel={autoPrLabel(autoPrView)} onPress={() => setAutoPrOpen(true)} style={styles.autoPr}>
              <GitPullRequestCreate size={18} color={autoPrActive(autoPrView) ? palette.accent : palette.muted} />
              <View style={styles.autoPrWords}>
                <Text style={[styles.autoPrName, { color: palette.ink }]}>Auto PR</Text>
                <Text style={[styles.autoPrAbout, { color: palette.muted }]}>{autoPrView.unavailable ?? autoPrPromise(autoPrView.autoMerge && !autoPrView.mergeLocked, "button")}</Text>
              </View>
              <Text style={[styles.autoPrAbout, { color: palette.muted }]}>{autoPrActive(autoPrView) ? "On" : "Off"}</Text>
            </Pressable>
          </Card>
        ) : null}
        <AutoPrSheet visible={autoPrOpen} view={autoPrView} canChange from="firstCommit" onChange={(set) => setAutoPrChoice((was) => ({ ...was, ...set }))} onClose={() => setAutoPrOpen(false)} />

        {/* Collapsible Git Starting Point picker (PRO-629, 29.04) */}
        {showStartTarget && project ? (
          <>
            <SectionTitle>Start target</SectionTitle>
            <Card testID="start-target-card" style={styles.group}>
              <Pressable
                testID="start-target-toggle"
                accessibilityRole="button"
                accessibilityLabel="Start target"
                accessibilityState={{ expanded: startTargetExpanded }}
                onPress={() => setStartTargetExpanded((prev) => !prev)}
                style={[styles.choice, { backgroundColor: startTarget.kind !== "default" ? palette.selected : palette.raised }]}
              >
                {startTarget.kind === "pr" ? (
                  <GitPullRequest size={17} color={palette.success} />
                ) : startTarget.kind === "branch" ? (
                  <GitBranch size={17} color={palette.info} />
                ) : (
                  <GitCommitVertical size={17} color={palette.accent} />
                )}
                <View style={styles.flex}>
                  <Text numberOfLines={1} style={[styles.choiceLabel, { color: palette.ink }]}>
                    {startTargetLabel}
                  </Text>
                  <Text numberOfLines={1} style={[styles.detail, { color: palette.muted }]}>
                    {startTargetDetail}
                  </Text>
                </View>
                {startTargetExpanded ? (
                  <ChevronUp size={17} color={palette.muted} />
                ) : (
                  <ChevronDown size={17} color={palette.muted} />
                )}
              </Pressable>

              {startTargetExpanded ? (
                <View testID="start-target-options" style={styles.targetActions}>
                  <Pressable
                    testID="pick-base-ref"
                    accessibilityRole="button"
                    accessibilityLabel="New worktree from base ref"
                    onPress={() => setPickerTab("baseRef")}
                    style={[
                      styles.targetPill,
                      {
                        backgroundColor: startTarget.kind === "baseRef" ? palette.selected : palette.raised,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <GitCommitVertical size={14} color={palette.accent} />
                    <Text style={[styles.targetPillText, { color: palette.ink }]}>New worktree from base ref</Text>
                  </Pressable>
                  <Pressable
                    testID="pick-existing-branch"
                    accessibilityRole="button"
                    accessibilityLabel="Existing branch"
                    onPress={() => setPickerTab("branch")}
                    style={[
                      styles.targetPill,
                      {
                        backgroundColor: startTarget.kind === "branch" ? palette.selected : palette.raised,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <GitBranch size={14} color={palette.info} />
                    <Text style={[styles.targetPillText, { color: palette.ink }]}>Existing branch</Text>
                  </Pressable>
                  <Pressable
                    testID="pick-checkout-pr"
                    accessibilityRole="button"
                    accessibilityLabel="Checkout PR"
                    onPress={() => setPickerTab("pr")}
                    style={[
                      styles.targetPill,
                      {
                        backgroundColor: startTarget.kind === "pr" ? palette.selected : palette.raised,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <GitPullRequest size={14} color={palette.success} />
                    <Text style={[styles.targetPillText, { color: palette.ink }]}>Checkout PR</Text>
                  </Pressable>
                  {startTarget.kind !== "default" ? (
                    <Pressable
                      testID="reset-start-target"
                      accessibilityRole="button"
                      accessibilityLabel="Reset start target"
                      onPress={() => selectStartTarget({ kind: "default" })}
                      style={[styles.targetPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
                    >
                      <X size={13} color={palette.muted} />
                      <Text style={[styles.targetPillText, { color: palette.muted }]}>Reset</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </Card>
          </>
        ) : null}

        <SectionTitle>Agent</SectionTitle>
        <Card style={styles.group}>
          {options.agents.map((candidate) =>
            choice(
              candidate.id,
              candidate.name,
              candidate.id === choices.agent,
              () => change(agentDefaults(candidate)),
              candidate.available ? undefined : `Not installed · ${candidate.installHint || "install it with its setup guide"}`,
              !candidate.available,
            ),
          )}
        </Card>
        {agent && agent.models.length ? (
          <>
            <SectionTitle>Model</SectionTitle>
            <Card style={styles.group}>
              {agent.models.map((candidate) =>
                choice(candidate.id, candidate.label, candidate.id === choices.model, () => setChoices(chooseModel(choices, agent, candidate.id))),
              )}
            </Card>
          </>
        ) : null}
        <AccountChoices agent={agent} choices={choices} onChange={change} />
        {agent?.effort && model && model.efforts.length ? (
          <>
            <SectionTitle>Effort</SectionTitle>
            <Card style={styles.row}>
              {model.efforts.map((effort) => (
                <Pressable
                  key={effort}
                  accessibilityRole="button"
                  accessibilityState={{ selected: effort === choices.effort }}
                  onPress={() => change({ effort })}
                  style={[styles.pill, { backgroundColor: effort === choices.effort ? palette.selected : palette.raised }]}
                >
                  <Text style={[styles.choiceLabel, { color: palette.ink }]}>{effort}</Text>
                </Pressable>
              ))}
            </Card>
          </>
        ) : null}
        {agent?.permissionModes !== false ? (
          <>
            <SectionTitle>Permissions</SectionTitle>
            <Card style={styles.group}>
              {options.modes.map((mode) => choice(mode.id, mode.label, mode.id === choices.mode, () => change({ mode: mode.id })))}
            </Card>
          </>
        ) : null}
        {agent?.id === "codex" && options.nativeCodex ? (
          <Text style={[styles.detail, styles.note, { color: palette.muted }]}>
            Native Codex is on for {words.this}: unless you choose Ask every time, the session connects to Codex directly.
          </Text>
        ) : null}

        <SectionTitle>First message</SectionTitle>
        <Card style={styles.block}>
          <TextInput
            accessibilityLabel="Session title"
            value={choices.title}
            onChangeText={(nextTitle) => change({ title: nextTitle })}
            placeholder="Title (optional)"
            placeholderTextColor={palette.faint}
            style={[styles.input, { color: palette.ink, borderColor: palette.border }]}
          />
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
            style={[styles.input, styles.message, { color: palette.ink, borderColor: palette.border }]}
          />

          {/* Attached initial photos & files strip (PRO-629, 29.04) */}
          {attachedItems.length > 0 ? (
            <View testID="initial-attachments-strip" style={styles.attachmentsStrip}>
              {attachedItems.map((item) => (
                <View
                  key={item.id}
                  testID={`attachment-chip-${item.id}`}
                  style={[styles.attachmentChip, { backgroundColor: palette.raised, borderColor: palette.border }]}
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
                <Pressable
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
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel dictation"
                onPress={cancelDictation}
                style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <X size={16} color={palette.ink} />
              </Pressable>
              <View style={[styles.liveDictationBadge, { backgroundColor: paletteTint(palette.danger, "24") ?? palette.raised }]}>
                <Text style={[styles.liveDictationText, { color: palette.danger }]}>Listening</Text>
              </View>
              <Waveform levels={dictation.levels} height={26} />
              <Pressable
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
                <Pressable
                  testID="attach-photo-library"
                  accessibilityRole="button"
                  accessibilityLabel="Photo Library"
                  disabled={busy}
                  onPress={() => { void pickPhotoLibrary(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  <ImagePlus size={14} color={palette.muted} />
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Photo</Text>
                </Pressable>
                <Pressable
                  testID="attach-take-photo"
                  accessibilityRole="button"
                  accessibilityLabel="Take Photo"
                  disabled={busy}
                  onPress={() => { void takePhoto(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  <Camera size={14} color={palette.muted} />
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Camera</Text>
                </Pressable>
                <Pressable
                  testID="attach-choose-file"
                  accessibilityRole="button"
                  accessibilityLabel="Choose File"
                  disabled={busy}
                  onPress={() => { void pickFiles(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  <Paperclip size={14} color={palette.muted} />
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>File</Text>
                </Pressable>
                <Pressable
                  testID="attach-paste-image"
                  accessibilityRole="button"
                  accessibilityLabel="Paste Image"
                  disabled={busy}
                  onPress={() => { void pasteClipboard(); }}
                  style={[styles.toolBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  <ClipboardPaste size={14} color={palette.muted} />
                  <Text style={[styles.toolLabel, { color: palette.ink }]}>Paste</Text>
                </Pressable>
              </View>
              {dictation.available ? (
                <Pressable
                  testID="new-session-dictate"
                  accessibilityRole="button"
                  accessibilityLabel="Dictate"
                  disabled={busy}
                  onPress={() => { void beginDictation(); }}
                  style={[styles.dictatePill, { backgroundColor: accentSoft, borderColor: accentBorder }]}
                >
                  <Mic size={14} color={palette.accent} />
                  <Text style={[styles.dictateLabel, { color: palette.accent }]}>Dictate</Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </Card>

        {error ? <Text accessibilityRole="alert" style={[styles.detail, styles.note, { color: palette.danger }]}>{error}</Text> : null}
        <Button label={startButtonLabel} disabled={!!reason || busy} onPress={() => void start()} />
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
  autoPr: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  autoPrWords: { flex: 1, gap: 2 },
  autoPrName: { fontSize: 15, fontWeight: "600" },
  autoPrAbout: { fontSize: 13 },
  flex: { flex: 1 },
  group: { padding: 6, gap: 4 },
  row: { padding: 8, flexDirection: "row", flexWrap: "wrap", gap: 8 },
  block: { padding: 12, gap: 10 },
  choice: { minHeight: 48, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, flexDirection: "row", alignItems: "center", gap: 10 },
  choiceLabel: { fontSize: 15, fontWeight: "600" },
  pill: { minHeight: 44, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, justifyContent: "center" },
  detail: { fontSize: 13, lineHeight: 18 },
  note: { paddingHorizontal: 4 },
  input: { minHeight: 44, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, fontSize: 16 },
  message: { minHeight: 120, paddingTop: 10, textAlignVertical: "top" },
  targetActions: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 4, paddingTop: 4, paddingBottom: 2 },
  targetPill: {
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  targetPillText: { fontSize: 12.5, fontWeight: "600" },
  attachmentsStrip: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  attachmentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingLeft: 6,
    paddingRight: 8,
    paddingVertical: 6,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  attachmentThumb: { width: 32, height: 32, borderRadius: 7 },
  attachmentIconBox: { width: 32, height: 32, borderRadius: 7, alignItems: "center", justifyContent: "center" },
  attachmentCopy: { maxWidth: 130, gap: 1 },
  attachmentName: { fontSize: 12, fontWeight: "600" },
  attachmentSize: { fontSize: 10.5, fontVariant: ["tabular-nums"] },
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
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  toolLabel: { fontSize: 12.5, fontWeight: "500" },
  dictatePill: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dictateLabel: { fontSize: 12.5, fontWeight: "600" },
  dictationErrorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  liveDictationBadge: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 999,
  },
  liveDictationText: { fontSize: 11, fontWeight: "700" },
});
