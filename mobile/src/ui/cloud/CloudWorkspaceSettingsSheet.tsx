import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Archive, ArchiveRestore, Camera, Check, FolderGit2, GitBranch, History, Layers, X } from "lucide-react-native";
import type {
  CloudProviderSetup,
  CloudWorkspace,
  CloudWorkspaceIdleSuspend,
  CloudWorkspaceSettingsPatch,
  CloudWorkspaceSnapshotItem,
} from "@mobile/cloud/api";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { idleChoices, launchRefusal, sizeDetail } from "@mobile/cloud/launch";
import { Notice } from "@mobile/ui/Notice";
import { priceText } from "@mobile/ui/PriceLines";
import { Spinner } from "@mobile/ui/Spinner";
import { useTheme } from "@mobile/ui/theme";

export interface CloudWorkspaceSettingsSheetProps {
  visible: boolean;
  catalog: CloudCatalog;
  workspace: CloudWorkspace;
  organizationName: string;
  onClose(): void;
  onUpdated?: (workspace: CloudWorkspace) => void;
}

const DEFAULT_IDLE_CHOICES = [15, 30, 60, 120, 240];

function formatIdleShort(minutes: number): string {
  if (minutes === 0) return "Never";
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours}h` : `${minutes}m`;
}

function formatIdleSummary(minutes: number): string {
  if (minutes === 0) return "Never";
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours} ${hours === 1 ? "hr" : "hrs"}` : `${minutes} min`;
}

function formatBytes(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = Math.max(1, Math.round(bytes / (1024 * 1024)));
  return `${mb} MB`;
}

function formatSnapshotTime(timestamp: number): string {
  const diffMs = Math.max(0, Date.now() - timestamp);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatSignedPrice(deltaMicros: number, currency: string): string {
  const sign = deltaMicros > 0 ? "+" : deltaMicros < 0 ? "-" : "";
  return `${sign}${priceText(Math.abs(deltaMicros), currency)}`;
}

/**
 * Manager Workspace Settings & Snapshots bottom sheet (PRO-632, board 32.03):
 * - Auto-stop idle timeout picker
 * - Machine size selector with live hourly rate & price-impact preview
 * - Attached repositories summary
 * - Workspace snapshots list
 * - Archive / Unarchive lifecycle confirmation
 */
export function CloudWorkspaceSettingsSheet({
  visible,
  catalog,
  workspace,
  organizationName,
  onClose,
  onUpdated,
}: CloudWorkspaceSettingsSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const canUpdateSettings = catalog.api?.updatesWorkspaceSettings?.() === true;
  const canListSnapshots = catalog.api?.listsWorkspaceSnapshots?.() === true;
  const canArchive = catalog.api?.archivesWorkspaces?.() === true;

  const [setup, setSetup] = useState<CloudProviderSetup | null>(null);
  const [idleConfig, setIdleConfig] = useState<CloudWorkspaceIdleSuspend | null>(null);
  const [snapshots, setSnapshots] = useState<CloudWorkspaceSnapshotItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const [selectedIdle, setSelectedIdle] = useState<number | null>(workspace.idleSuspendMinutes ?? null);
  const [selectedMachineClass, setSelectedMachineClass] = useState<string | null>(workspace.machineClassId ?? null);

  // Sync local selection when workspace updates or sheet opens.
  useEffect(() => {
    if (!visible) return;
    setSelectedIdle(workspace.idleSuspendMinutes ?? null);
    setSelectedMachineClass(workspace.machineClassId ?? null);
    setError(null);
    setSavedNote(null);
  }, [visible, workspace.id, workspace.idleSuspendMinutes, workspace.machineClassId]);

  // Read-only metadata fetch when sheet opens.
  useEffect(() => {
    if (!visible) return;
    let active = true;
    setLoading(true);
    const jobs: Promise<void>[] = [];

    if (canUpdateSettings && typeof catalog.api.providerSetup === "function") {
      jobs.push(
        catalog.api
          .providerSetup(workspace.orgId, workspace.provider)
          .then((result) => {
            if (!active) return;
            setSetup(result);
            setSelectedMachineClass((current) => current ?? result.defaults.machineClassId ?? null);
            setSelectedIdle((current) => current ?? result.defaults.idleSuspendMinutes ?? null);
          })
          .catch(() => undefined),
      );
    }
    if (canUpdateSettings && typeof catalog.api.idleSuspend === "function") {
      jobs.push(
        catalog.api
          .idleSuspend(workspace.orgId, workspace.id)
          .then((result) => {
            if (!active) return;
            setIdleConfig(result);
            if (result.idleSuspendMinutes != null) {
              setSelectedIdle(result.idleSuspendMinutes);
            }
          })
          .catch(() => undefined),
      );
    }
    if (canListSnapshots && typeof catalog.api.snapshots === "function") {
      jobs.push(
        catalog.api
          .snapshots(workspace.orgId, workspace.id)
          .then((list) => {
            if (active) setSnapshots(list);
          })
          .catch(() => {
            if (active) setSnapshots([]);
          }),
      );
    }

    void Promise.all(jobs).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [canListSnapshots, canUpdateSettings, catalog.api, visible, workspace.id, workspace.orgId, workspace.provider]);

  const idleOptions = useMemo(() => {
    if (idleConfig?.allowedIdleSuspendMinutes?.length) {
      return idleChoices({
        allowedIdleSuspendMinutes: idleConfig.allowedIdleSuspendMinutes,
        maxIdleSuspendMinutes: idleConfig.maxIdleSuspendMinutes,
      });
    }
    if (setup?.allowedIdleSuspendMinutes?.length) {
      return idleChoices(setup);
    }
    return DEFAULT_IDLE_CHOICES;
  }, [idleConfig, setup]);

  const initialIdle = idleConfig?.idleSuspendMinutes ?? workspace.idleSuspendMinutes ?? setup?.defaults.idleSuspendMinutes ?? null;
  const currentMachineId = workspace.machineClassId ?? setup?.defaults.machineClassId ?? null;
  const machineClasses = setup?.machineClasses ?? [];
  const currency = setup?.currency ?? "USD";

  const currentClass = machineClasses.find((entry) => entry.id === currentMachineId) ?? null;
  const chosenClass = machineClasses.find((entry) => entry.id === selectedMachineClass) ?? currentClass;

  const idleChanged = selectedIdle !== null && selectedIdle !== initialIdle;
  const machineChanged = selectedMachineClass !== null && selectedMachineClass !== currentMachineId;
  const hasChanges = idleChanged || machineChanged;

  const hourlyDeltaMicros =
    machineChanged && currentClass?.activeHourlyMicros != null && chosenClass?.activeHourlyMicros != null
      ? chosenClass.activeHourlyMicros - currentClass.activeHourlyMicros
      : null;

  const saveSettings = useCallback(async () => {
    if (!canUpdateSettings || !hasChanges || saving) return;
    setSaving(true);
    setError(null);
    setSavedNote(null);
    const patch: CloudWorkspaceSettingsPatch = {
      ...(idleChanged && selectedIdle !== null ? { idleSuspendMinutes: selectedIdle } : {}),
      ...(machineChanged && selectedMachineClass
        ? { machineClassId: selectedMachineClass, confirmProviderSpend: true }
        : {}),
    };
    try {
      const result = await catalog.api.patchWorkspaceSettings(workspace.orgId, workspace.id, patch);
      if (result.operation) {
        catalog.adopt(workspace.orgId, { workspace: result.workspace, operation: result.operation });
      }
      void catalog.refresh();
      onUpdated?.(result.workspace);
      setSavedNote("Workspace settings saved.");
    } catch (cause) {
      setError(launchRefusal(cause).text);
    } finally {
      setSaving(false);
    }
  }, [
    canUpdateSettings,
    catalog,
    hasChanges,
    idleChanged,
    machineChanged,
    onUpdated,
    saving,
    selectedIdle,
    selectedMachineClass,
    workspace.id,
    workspace.orgId,
  ]);

  const runArchiveToggle = useCallback(
    (action: "archive" | "unarchive") => {
      if (!canArchive || archiving) return;
      const isArchive = action === "archive";
      Alert.alert(
        isArchive ? "Archive this workspace?" : "Unarchive this workspace?",
        isArchive
          ? "Stops compute and moves this workspace out of the active list. Saved encrypted conversations remain readable, and managers can unarchive anytime."
          : "Restores this workspace to the active list in a stopped state until you explicitly start it.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: isArchive ? "Archive" : "Unarchive",
            style: isArchive ? "destructive" : "default",
            onPress: () => {
              setArchiving(true);
              setError(null);
              const call = isArchive
                ? catalog.api.archiveWorkspace(workspace.orgId, workspace.id)
                : catalog.api.unarchiveWorkspace(workspace.orgId, workspace.id);
              void call
                .then((lifecycle) => {
                  catalog.adopt(workspace.orgId, lifecycle);
                  onUpdated?.(lifecycle.workspace);
                  setSavedNote(isArchive ? "Workspace archived." : "Workspace unarchived.");
                })
                .catch((cause: unknown) => {
                  setError(launchRefusal(cause).text);
                })
                .finally(() => {
                  setArchiving(false);
                });
            },
          },
        ],
      );
    },
    [archiving, canArchive, catalog, onUpdated, workspace.id, workspace.orgId],
  );

  if (!visible) return null;

  const isArchived = workspace.state === "archived";
  const repositories = workspace.repositories ?? [];
  const chosenRateLabel =
    chosenClass?.activeHourlyMicros != null ? `${priceText(chosenClass.activeHourlyMicros, currency)}/hr` : null;

  const saveLabel = saving
    ? "Saving settings…"
    : machineChanged && chosenClass
      ? `Save settings · Apply ${chosenClass.label}${chosenRateLabel ? ` (${chosenRateLabel})` : ""}`
      : "Save settings";

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      animationType="slide"
      onRequestClose={saving || archiving ? undefined : onClose}
    >
      <View style={styles.backdrop}>
        <Pressable
          testID="cloud-settings-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close workspace settings"
          onPress={saving || archiving ? undefined : onClose}
          style={styles.scrim}
        />
        <View
          testID="cloud-settings-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={saving || archiving ? undefined : onClose}
          style={[
            styles.sheet,
            {
              backgroundColor: palette.page,
              borderColor: palette.border,
              paddingBottom: insets.bottom + 18,
            },
          ]}
        >
        <View style={styles.handleRow}>
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />
        </View>

        {/* Sheet Header */}
        <View style={[styles.header, { borderBottomColor: palette.border }]}>
          <View style={styles.headerCopy}>
            <View style={styles.headerTitleRow}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Workspace settings
              </Text>
              <View style={[styles.managerBadge, { backgroundColor: `${palette.accent}24`, borderColor: `${palette.accent}52` }]}>
                <Text style={[styles.managerBadgeText, { color: palette.accent }]}>Manager</Text>
              </View>
            </View>
            <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
              {workspace.name} · {organizationName}
            </Text>
          </View>
          <Pressable
            testID="cloud-settings-close"
            accessibilityRole="button"
            accessibilityLabel="Close workspace settings"
            disabled={saving || archiving}
            onPress={onClose}
            style={[styles.closeButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={17} color={palette.ink} />
          </Pressable>
        </View>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          {error ? <Notice testID="cloud-settings-error" tone="danger" text={error} /> : null}
          {savedNote ? <Notice testID="cloud-settings-saved" tone="success" text={savedNote} /> : null}
          {loading ? (
            <View style={styles.loadingRow}>
              <Spinner size={14} color={palette.muted} />
              <Text style={[styles.loadingText, { color: palette.muted }]}>Loading workspace settings…</Text>
            </View>
          ) : null}

          {/* 1. Auto-Stop Idle Timeout Picker */}
          {canUpdateSettings ? (
            <View testID="settings-idle-section" style={styles.section}>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionLabel, { color: palette.muted }]}>AUTO-STOP IDLE TIMEOUT</Text>
                {selectedIdle !== null ? (
                  <Text testID="settings-idle-value" style={[styles.sectionAccentValue, { color: palette.accent }]}>
                    {formatIdleSummary(selectedIdle)}
                  </Text>
                ) : null}
              </View>
              <View style={[styles.idleRow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                {idleOptions.map((minutes) => {
                  const selected = selectedIdle === minutes;
                  return (
                    <Pressable
                      key={minutes}
                      testID={`settings-idle-${minutes}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Auto-stop ${formatIdleSummary(minutes)}`}
                      accessibilityState={{ selected, disabled: saving }}
                      disabled={saving}
                      onPress={() => {
                        setSelectedIdle(minutes);
                        setSavedNote(null);
                      }}
                      style={[
                        styles.idleButton,
                        selected
                          ? { backgroundColor: palette.card, borderColor: palette.border, borderWidth: StyleSheet.hairlineWidth }
                          : null,
                      ]}
                    >
                      <Text
                        style={[
                          styles.idleButtonText,
                          { color: selected ? palette.ink : palette.muted, fontWeight: selected ? "600" : "500" },
                        ]}
                      >
                        {formatIdleShort(minutes)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={[styles.helperText, { color: palette.muted }]}>
                Suspends compute automatically after inactivity so you aren&apos;t billed for idle machines.
              </Text>
            </View>
          ) : null}

          {/* 2. Machine Size Selector + Live Hourly Rate / Price-Impact Preview */}
          {canUpdateSettings && machineClasses.length > 0 ? (
            <View testID="settings-machine-section" style={styles.section}>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionLabel, { color: palette.muted }]}>MACHINE SIZE</Text>
                <Text style={[styles.sectionMetaMono, { color: palette.faint }]}>{workspace.provider}</Text>
              </View>

              <View style={styles.machineList}>
                {machineClasses.map((cls) => {
                  const selected = cls.id === (selectedMachineClass ?? currentMachineId);
                  const isCurrent = cls.id === currentMachineId;
                  const rate =
                    cls.activeHourlyMicros != null ? `${priceText(cls.activeHourlyMicros, currency)}/hr` : null;
                  return (
                    <Pressable
                      key={cls.id}
                      testID={`settings-size-${cls.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={[cls.label, sizeDetail(cls), rate].filter(Boolean).join(", ")}
                      accessibilityState={{ selected, disabled: saving }}
                      disabled={saving}
                      onPress={() => {
                        setSelectedMachineClass(cls.id);
                        setSavedNote(null);
                      }}
                      style={[
                        styles.machineCard,
                        {
                          backgroundColor: selected ? palette.selected : palette.card,
                          borderColor: selected ? `${palette.accent}66` : palette.border,
                          borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                        },
                      ]}
                    >
                      <View style={styles.machineLeft}>
                        <View
                          style={[
                            styles.radio,
                            selected
                              ? { backgroundColor: palette.accent, borderColor: palette.accent }
                              : { borderColor: palette.border },
                          ]}
                        >
                          {selected ? <Check size={11} color={palette.accentInk} strokeWidth={2.5} /> : null}
                        </View>
                        <View style={styles.machineCopy}>
                          <View style={styles.machineNameRow}>
                            <Text style={[styles.machineName, { color: palette.ink }]}>{cls.label}</Text>
                            {isCurrent ? (
                              <View style={[styles.inlineBadge, { backgroundColor: palette.raised }]}>
                                <Text style={[styles.inlineBadgeText, { color: palette.muted }]}>Current</Text>
                              </View>
                            ) : null}
                          </View>
                          <Text style={[styles.machineSpecs, { color: palette.muted }]}>{sizeDetail(cls)}</Text>
                        </View>
                      </View>
                      {rate ? (
                        <Text
                          style={[
                            styles.machineRate,
                            { color: selected ? palette.ink : palette.muted },
                          ]}
                        >
                          {rate}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>

              {/* Price-Impact Preview Card */}
              {hasChanges ? (
                <View
                  testID="settings-price-impact"
                  style={[
                    styles.impactCard,
                    { backgroundColor: `${palette.accent}1f`, borderColor: `${palette.accent}52` },
                  ]}
                >
                  <View style={styles.impactHeader}>
                    <View style={styles.impactCopy}>
                      <Text style={[styles.impactTitle, { color: palette.accent }]}>
                        {machineChanged ? "Price impact preview" : "Pending settings update"}
                      </Text>
                      <Text style={[styles.impactBody, { color: palette.ink }]}>
                        {machineChanged
                          ? "Resizing triggers a brief restart. Active agent turns resume cleanly."
                          : `Auto-stop idle timeout will update to ${formatIdleSummary(selectedIdle ?? 0)}.`}
                      </Text>
                    </View>
                    {hourlyDeltaMicros !== null ? (
                      <View style={styles.impactNumbers}>
                        <Text testID="settings-price-delta" style={[styles.impactDelta, { color: palette.accent }]}>
                          {formatSignedPrice(hourlyDeltaMicros, currency)}/hr
                        </Text>
                        <Text style={[styles.impactMonthly, { color: palette.muted }]}>
                          {formatSignedPrice(hourlyDeltaMicros * 720, currency)}/30d max
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Pressable
                    testID="settings-save-button"
                    accessibilityRole="button"
                    accessibilityLabel={saveLabel}
                    accessibilityState={{ disabled: saving }}
                    disabled={saving}
                    onPress={() => void saveSettings()}
                    style={({ pressed }) => [
                      styles.saveButton,
                      { backgroundColor: palette.accent, opacity: saving ? 0.55 : pressed ? 0.8 : 1 },
                    ]}
                  >
                    <Check size={16} color={palette.accentInk} />
                    <Text style={[styles.saveButtonText, { color: palette.accentInk }]}>{saveLabel}</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : canUpdateSettings && hasChanges ? (
            <Pressable
              testID="settings-save-button"
              accessibilityRole="button"
              accessibilityLabel={saveLabel}
              disabled={saving}
              onPress={() => void saveSettings()}
              style={({ pressed }) => [
                styles.saveButton,
                { backgroundColor: palette.accent, opacity: saving ? 0.55 : pressed ? 0.8 : 1 },
              ]}
            >
              <Check size={16} color={palette.accentInk} />
              <Text style={[styles.saveButtonText, { color: palette.accentInk }]}>{saveLabel}</Text>
            </Pressable>
          ) : null}

          {/* 3. Attached Repositories Summary */}
          <View testID="settings-repos-section" style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionLabel, { color: palette.muted }]}>
                {`ATTACHED REPOSITORIES (${repositories.length})`}
              </Text>
              <Text style={[styles.sectionMeta, { color: palette.faint }]}>GitHub</Text>
            </View>
            <View style={[styles.listCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
              {repositories.length > 0 ? (
                repositories.map((repo, index) => {
                  const name = repo.fullName ?? repo.identity ?? `Repository ${index + 1}`;
                  const branch = repo.primary ? workspace.launch?.workBranch : null;
                  return (
                    <View
                      key={`${name}-${index}`}
                      style={[
                        styles.listRow,
                        index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                      ]}
                    >
                      <View style={styles.repoLeft}>
                        {repo.primary ? (
                          <GitBranch size={16} color={palette.accent} />
                        ) : (
                          <FolderGit2 size={16} color={palette.muted} />
                        )}
                        <View style={styles.repoCopy}>
                          <View style={styles.machineNameRow}>
                            <Text numberOfLines={1} style={[styles.repoName, { color: palette.ink }]}>
                              {name}
                            </Text>
                            {repo.primary ? (
                              <View style={[styles.inlineBadge, { backgroundColor: `${palette.accent}24` }]}>
                                <Text style={[styles.inlineBadgeText, { color: palette.accent }]}>Primary</Text>
                              </View>
                            ) : null}
                          </View>
                          {branch ? (
                            <Text numberOfLines={1} style={[styles.repoMeta, { color: palette.muted }]}>
                              {branch}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                      <View style={[styles.greenDot, { backgroundColor: palette.success }]} />
                    </View>
                  );
                })
              ) : (
                <View style={styles.emptyRow}>
                  <Text style={[styles.helperText, { color: palette.muted }]}>No repositories attached to this workspace.</Text>
                </View>
              )}
            </View>
          </View>

          {/* 4. Snapshots List */}
          {canListSnapshots ? (
            <View testID="settings-snapshots-section" style={styles.section}>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionLabel, { color: palette.muted }]}>
                  {`SNAPSHOTS (${snapshots?.length ?? 0})`}
                </Text>
                <Text style={[styles.sectionMeta, { color: palette.faint }]}>Auto-saved on suspend</Text>
              </View>
              <View style={[styles.listCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
                {snapshots && snapshots.length > 0 ? (
                  snapshots.map((snap, index) => {
                    const size = formatBytes(snap.sizeBytes);
                    const kindLabel = snap.kind ? snap.kind.charAt(0).toUpperCase() + snap.kind.slice(1) : "Snapshot";
                    const meta = [kindLabel, formatSnapshotTime(snap.createdAt), size].filter(Boolean).join(" · ");
                    const ready = snap.state === "ready";
                    const Icon = snap.kind === "manual" ? Camera : snap.kind === "auto" ? History : Layers;
                    return (
                      <View
                        key={snap.id}
                        testID={`settings-snapshot-${snap.id}`}
                        style={[
                          styles.listRow,
                          index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                        ]}
                      >
                        <View style={styles.repoLeft}>
                          <View style={[styles.snapshotIcon, { backgroundColor: palette.raised }]}>
                            <Icon size={15} color={snap.kind === "manual" ? palette.ink : palette.muted} />
                          </View>
                          <View style={styles.repoCopy}>
                            <Text numberOfLines={1} style={[styles.repoName, { color: palette.ink }]}>
                              {snap.label ?? snap.id}
                            </Text>
                            <Text numberOfLines={1} style={[styles.snapshotMeta, { color: palette.muted }]}>
                              {meta}
                            </Text>
                          </View>
                        </View>
                        <View
                          style={[
                            styles.stateBadge,
                            { backgroundColor: ready ? `${palette.success}24` : palette.raised },
                          ]}
                        >
                          <Text
                            style={[
                              styles.stateBadgeText,
                              { color: ready ? palette.success : palette.muted },
                            ]}
                          >
                            {snap.state.charAt(0).toUpperCase() + snap.state.slice(1)}
                          </Text>
                        </View>
                      </View>
                    );
                  })
                ) : (
                  <View style={styles.emptyRow}>
                    <Text style={[styles.helperText, { color: palette.muted }]}>
                      {snapshots === null ? "Loading snapshots…" : "No snapshots saved yet."}
                    </Text>
                  </View>
                )}
              </View>
            </View>
          ) : null}

          {/* 5. Archive / Unarchive Lifecycle Action */}
          {canArchive ? (
            <View
              testID="settings-archive-section"
              style={[styles.archiveCard, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <View style={styles.archiveTop}>
                <View
                  style={[
                    styles.archiveIcon,
                    { backgroundColor: isArchived ? `${palette.accent}24` : `${palette.danger}24` },
                  ]}
                >
                  {isArchived ? (
                    <ArchiveRestore size={16} color={palette.accent} />
                  ) : (
                    <Archive size={16} color={palette.danger} />
                  )}
                </View>
                <View style={styles.archiveCopy}>
                  <Text style={[styles.archiveTitle, { color: palette.ink }]}>
                    {isArchived ? "Unarchive workspace" : "Archive workspace"}
                  </Text>
                  <Text style={[styles.helperText, { color: palette.muted }]}>
                    {isArchived
                      ? "Restores this workspace to the active list in a stopped state until you explicitly start it."
                      : "Stops compute and moves this workspace out of the active list. Saved encrypted conversations remain readable, and managers can unarchive anytime."}
                  </Text>
                </View>
              </View>
              <Pressable
                testID={isArchived ? "settings-unarchive-button" : "settings-archive-button"}
                accessibilityRole="button"
                accessibilityLabel={isArchived ? "Unarchive workspace" : "Archive workspace"}
                disabled={archiving}
                onPress={() => runArchiveToggle(isArchived ? "unarchive" : "archive")}
                style={({ pressed }) => [
                  styles.archiveButton,
                  {
                    backgroundColor: isArchived ? palette.raised : `${palette.danger}24`,
                    borderColor: isArchived ? palette.border : `${palette.danger}55`,
                    opacity: archiving ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                {isArchived ? (
                  <ArchiveRestore size={15} color={palette.ink} />
                ) : (
                  <Archive size={15} color={palette.danger} />
                )}
                <Text style={[styles.archiveButtonText, { color: isArchived ? palette.ink : palette.danger }]}>
                  {archiving
                    ? isArchived
                      ? "Unarchiving…"
                      : "Archiving…"
                    : isArchived
                      ? "Unarchive workspace"
                      : "Archive workspace"}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.52)" },
  scrim: { flex: 1 },
  sheet: {
    maxHeight: "90%",
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  handleRow: { alignItems: "center", paddingTop: 10, paddingBottom: 6 },
  handle: { width: 40, height: 4, borderRadius: 2, opacity: 0.55 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerCopy: { flex: 1, minWidth: 0 },
  headerTitleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  title: { fontSize: 18, fontWeight: "600", lineHeight: 23 },
  subtitle: { fontSize: 12.5, lineHeight: 17, marginTop: 2 },
  managerBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  managerBadgeText: { fontSize: 11, fontWeight: "600" },
  closeButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: { flexGrow: 0 },
  body: { padding: 16, gap: 18 },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  loadingText: { fontSize: 13, lineHeight: 18 },
  section: { gap: 8 },
  sectionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  sectionLabel: { fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6 },
  sectionAccentValue: { fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
  sectionMeta: { fontSize: 11.5 },
  sectionMetaMono: { fontSize: 11.5, fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }) },
  idleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    padding: 4,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
  },
  idleButton: {
    flexGrow: 1,
    minWidth: 52,
    minHeight: 36,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  idleButtonText: { fontSize: 13, fontVariant: ["tabular-nums"] },
  helperText: { fontSize: 12, lineHeight: 17 },
  machineList: { gap: 8 },
  machineCard: {
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  machineLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 },
  radio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  machineCopy: { flex: 1, minWidth: 0, gap: 2 },
  machineNameRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  machineName: { fontSize: 14, fontWeight: "600", lineHeight: 19 },
  machineSpecs: { fontSize: 12, lineHeight: 17, fontVariant: ["tabular-nums"] },
  machineRate: {
    fontSize: 13,
    fontWeight: "600",
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontVariant: ["tabular-nums"],
  },
  inlineBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  inlineBadgeText: { fontSize: 10.5, fontWeight: "600" },
  impactCard: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  impactHeader: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 },
  impactCopy: { flex: 1, minWidth: 0, gap: 2 },
  impactTitle: { fontSize: 12.5, fontWeight: "600" },
  impactBody: { fontSize: 12, lineHeight: 17 },
  impactNumbers: { alignItems: "flex-end" },
  impactDelta: {
    fontSize: 14,
    fontWeight: "700",
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontVariant: ["tabular-nums"],
  },
  impactMonthly: {
    fontSize: 10.5,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontVariant: ["tabular-nums"],
  },
  saveButton: {
    minHeight: 44,
    borderRadius: 11,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  saveButtonText: { fontSize: 14, fontWeight: "600", textAlign: "center", flexShrink: 1 },
  listCard: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  listRow: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  emptyRow: { paddingHorizontal: 14, paddingVertical: 12 },
  repoLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 },
  repoCopy: { flex: 1, minWidth: 0, gap: 2 },
  repoName: {
    fontSize: 13.5,
    fontWeight: "600",
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  repoMeta: {
    fontSize: 11.5,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  greenDot: { width: 8, height: 8, borderRadius: 4 },
  snapshotIcon: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  snapshotMeta: { fontSize: 11.5, fontVariant: ["tabular-nums"] },
  stateBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  stateBadgeText: { fontSize: 11, fontWeight: "600" },
  archiveCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 12,
  },
  archiveTop: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  archiveIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  archiveCopy: { flex: 1, minWidth: 0, gap: 3 },
  archiveTitle: { fontSize: 14, fontWeight: "600" },
  archiveButton: {
    minHeight: 44,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  archiveButtonText: { fontSize: 13.5, fontWeight: "600" },
});
