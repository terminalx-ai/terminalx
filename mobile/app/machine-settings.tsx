import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { Stack, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  DownloadCloud,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Tablet,
  User,
  UserCheck,
} from "lucide-react-native";
import type { NewSessionAgent, NewSessionOptions } from "@mobile/data/host-api";
import {
  DRIVER_REQUIRED_MESSAGE,
  useHostAdmin,
} from "@mobile/data/use-artifacts-customizations";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { Notice } from "@mobile/ui/Notice";
import { Card, EmptyState } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import {
  formatAgentLabel,
  formatEffortLabel,
  formatRelativeTimeAgo,
  formatResetCountdown,
  hostAdminTone,
  updaterStateMeta,
} from "@mobile/components/host-admin/format";

const FALLBACK_AGENTS: readonly { id: string; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
];

const FALLBACK_EFFORTS: readonly (string | null)[] = [null, "low", "medium", "high"];

function ConnectedMachineSettingsScreen() {
  const router = useRouter();
  const split = useSplitPane();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();

  const connected = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Connected machine";

  const admin = useHostAdmin({
    api: connected ? app.api : null,
    autoLoad: connected,
  });

  const [sessionOptions, setSessionOptions] = useState<NewSessionOptions | null>(null);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [pendingRevokeId, setPendingRevokeId] = useState<string | null>(null);
  const [confirmInstallOpen, setConfirmInstallOpen] = useState(false);
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!connected || typeof app.api.newSessionOptions !== "function") {
      setSessionOptions(null);
      return;
    }
    let active = true;
    void app.api
      .newSessionOptions()
      .then((opts) => {
        if (active) setSessionOptions(opts);
      })
      .catch(() => {
        if (active) setSessionOptions(null);
      });
    return () => {
      active = false;
    };
  }, [app.api, connected]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await admin.refresh();
    } finally {
      setRefreshing(false);
    }
  }, [admin.refresh]);

  const agentOptions = useMemo<{ id: string | null; label: string }[]>(() => {
    const base: { id: string | null; label: string }[] = [
      { id: null, label: "Auto (Host default)" },
    ];
    if (sessionOptions?.agents?.length) {
      for (const ag of sessionOptions.agents) {
        base.push({ id: ag.id, label: ag.name || formatAgentLabel(ag.id) });
      }
      return base;
    }
    return [...base, ...FALLBACK_AGENTS];
  }, [sessionOptions]);

  const selectedAgentRecord: NewSessionAgent | null = useMemo(() => {
    if (!sessionOptions?.agents?.length) return null;
    const currentId = admin.settings?.defaultAgent;
    if (currentId) {
      return sessionOptions.agents.find((a) => a.id === currentId) ?? sessionOptions.agents[0] ?? null;
    }
    return sessionOptions.agents[0] ?? null;
  }, [admin.settings?.defaultAgent, sessionOptions]);

  const modelOptions = useMemo<{ id: string | null; label: string }[]>(() => {
    const list: { id: string | null; label: string }[] = [{ id: null, label: "Agent default" }];
    if (selectedAgentRecord?.models?.length) {
      for (const m of selectedAgentRecord.models) {
        const displayName = m.label || (m as { name?: string }).name || m.id;
        list.push({ id: m.id, label: displayName });
      }
    }
    return list;
  }, [selectedAgentRecord]);

  const effortOptions = useMemo<(string | null)[]>(() => {
    const selectedModel = selectedAgentRecord?.models?.find(
      (m) => m.id === admin.settings?.defaultModel,
    );
    if (selectedModel?.efforts?.length) {
      return [null, ...selectedModel.efforts];
    }
    return [...FALLBACK_EFFORTS];
  }, [admin.settings?.defaultModel, selectedAgentRecord]);

  const selectedModelLabel = useMemo(() => {
    const id = admin.settings?.defaultModel;
    if (!id) return "Agent default";
    const found = modelOptions.find((m) => m.id === id);
    return found?.label ?? id;
  }, [admin.settings?.defaultModel, modelOptions]);

  const settingsDisabled = !admin.canDrive || admin.busyAction === "settings";
  const privacyManaged = Boolean(admin.settings?.dataPrivacyManaged);
  const updater = admin.updater;
  const updaterMeta = updater
    ? updaterStateMeta(updater.state, updater.availableVersion)
    : null;

  const successColors = hostAdminTone(palette, "success");
  const accentColors = hostAdminTone(palette, "accent");
  const infoColors = hostAdminTone(palette, "info");
  const dangerColors = hostAdminTone(palette, "danger");

  const handleConfirmRevoke = async (deviceId: string) => {
    const res = await admin.revokeDevice(deviceId);
    if (res.ok) {
      setPendingRevokeId(null);
    }
  };

  const handleConfirmInstallUpdate = async () => {
    if (!updater) return;
    setInstallNotice(null);
    const res = await admin.installUpdate({
      ...(updater.updateId ? { updateId: updater.updateId } : {}),
      channel: updater.channel,
    });
    if (res.ok) {
      setConfirmInstallOpen(false);
      setInstallNotice(res.value.message || "Update installation started on host.");
    }
  };

  const isCompactFoldable = split.isEmbeddedInSplit && split.formFactor === "foldable";

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      {split.isEmbeddedInSplit ? null : <Stack.Screen options={{ title: hostName, headerShown: false }} />}

      {/* Sticky Header */}
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top + 6,
            backgroundColor: palette.page,
            borderBottomColor: palette.border,
          },
        ]}
      >
        {split.isEmbeddedInSplit ? (
          split.onToggleSidebar ? (
            <GlassIconButton
              testID="split-sidebar-toggle"
              label={split.sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
              size={isCompactFoldable ? 36 : 40}
              icon={split.sidebarCollapsed
                ? <PanelLeftOpen size={isCompactFoldable ? 17 : 19} color={palette.ink} strokeWidth={1.9} />
                : <PanelLeftClose size={isCompactFoldable ? 17 : 19} color={palette.ink} strokeWidth={1.9} />}
              onPress={split.onToggleSidebar}
            />
          ) : null
        ) : (
          <GlassIconButton
            label="Back to Settings"
            size={40}
            icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />
        )}

        <View style={styles.flex}>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
            {hostName}
          </Text>
          <View style={styles.subtitleRow}>
            <View
              style={[
                styles.dot,
                { backgroundColor: connected ? palette.success : palette.warning },
              ]}
            />
            <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
              {connected
                ? `Connected · ${admin.canDrive ? "Driver" : "View-only"}`
                : "Disconnected"}
              {updater?.platform ? ` · ${updater.platform}` : ""}
            </Text>
          </View>
        </View>

        {updater?.currentVersion ? (
          <View
            accessibilityLabel={`Host version ${updater.currentVersion}`}
            style={[
              styles.versionBadge,
              { backgroundColor: successColors.bg, borderColor: successColors.border },
            ]}
          >
            <Text style={[styles.versionBadgeText, { color: successColors.fg }]}>
              {isCompactFoldable ? `v${updater.currentVersion}` : `Host v${updater.currentVersion}`}
            </Text>
          </View>
        ) : null}
      </View>

      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, tabBarInset, 16) + 24 },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={palette.accent}
          />
        }
      >
        {!connected ? (
          <Notice
            tone="warning"
            title="Machine disconnected"
            text="Connect to this machine to view or change its settings, accounts, paired devices, and updates."
          />
        ) : null}

        {connected && admin.unavailableMessage ? (
          <Notice tone="info" text={admin.unavailableMessage} />
        ) : null}

        {connected && admin.supported && !admin.canDrive ? (
          <Notice tone="warning" text={DRIVER_REQUIRED_MESSAGE} />
        ) : null}

        {admin.error ? <Notice tone="danger" text={admin.error} /> : null}
        {installNotice ? <Notice tone="success" text={installNotice} /> : null}

        {connected && admin.loading && !admin.settings && !admin.accounts && !admin.devices ? (
          <EmptyState
            busy
            title="Reading machine settings…"
            detail={`Loading defaults, accounts, and paired devices from ${hostName}.`}
          />
        ) : null}

        {/* 1. Default Agent, Model & Reasoning Effort */}
        {admin.settings && admin.supported !== false ? (
          <View style={styles.section} testID="machine-defaults-section">
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>
              DEFAULT AGENT &amp; MODEL
            </Text>

            <Card>
              {/* Default Agent Row */}
              <Pressable
                testID="machine-default-agent-row"
                accessibilityRole="button"
                accessibilityLabel={`Default Agent, ${formatAgentLabel(admin.settings.defaultAgent)}`}
                disabled={settingsDisabled}
                onPress={() => {
                  setAgentPickerOpen((prev) => !prev);
                  setModelPickerOpen(false);
                }}
                style={({ pressed }) => [
                  styles.pickerRow,
                  pressed && { backgroundColor: palette.raised },
                  settingsDisabled && styles.disabledRow,
                ]}
              >
                <Text style={[styles.rowLabel, { color: palette.ink }]}>Default Agent</Text>
                <View style={styles.rowValueWrap}>
                  <Text numberOfLines={1} style={[styles.rowValue, { color: palette.muted }]}>
                    {formatAgentLabel(admin.settings.defaultAgent)}
                  </Text>
                  {agentPickerOpen ? (
                    <ChevronDown size={16} color={palette.accent} />
                  ) : (
                    <ChevronRight size={16} color={palette.faint} />
                  )}
                </View>
              </Pressable>

              {agentPickerOpen ? (
                <View
                  testID="machine-agent-picker-list"
                  style={[
                    styles.inlinePicker,
                    { backgroundColor: palette.page, borderTopColor: palette.border },
                  ]}
                >
                  {agentOptions.map((opt) => {
                    const selected = (admin.settings?.defaultAgent ?? null) === opt.id;
                    return (
                      <Pressable
                        key={opt.id ?? "auto"}
                        testID={`machine-agent-option-${opt.id ?? "auto"}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => {
                          setAgentPickerOpen(false);
                          void admin.updateSettings({
                            defaultAgent: opt.id,
                            defaultModel: null,
                          });
                        }}
                        style={[
                          styles.pickerOption,
                          selected && { backgroundColor: palette.selected },
                        ]}
                      >
                        <Text style={[styles.pickerOptionText, { color: palette.ink }]}>
                          {opt.label}
                        </Text>
                        {selected ? <Check size={16} color={palette.accent} /> : null}
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {/* Default Model Row */}
              <Pressable
                testID="machine-default-model-row"
                accessibilityRole="button"
                accessibilityLabel={`Default Model, ${selectedModelLabel}`}
                disabled={settingsDisabled}
                onPress={() => {
                  setModelPickerOpen((prev) => !prev);
                  setAgentPickerOpen(false);
                }}
                style={({ pressed }) => [
                  styles.pickerRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                  pressed && { backgroundColor: palette.raised },
                  settingsDisabled && styles.disabledRow,
                ]}
              >
                <Text style={[styles.rowLabel, { color: palette.ink }]}>Default Model</Text>
                <View style={styles.rowValueWrap}>
                  <Text numberOfLines={1} style={[styles.rowValue, { color: palette.muted }]}>
                    {selectedModelLabel}
                  </Text>
                  {modelPickerOpen ? (
                    <ChevronDown size={16} color={palette.accent} />
                  ) : (
                    <ChevronRight size={16} color={palette.faint} />
                  )}
                </View>
              </Pressable>

              {modelPickerOpen ? (
                <View
                  testID="machine-model-picker-list"
                  style={[
                    styles.inlinePicker,
                    { backgroundColor: palette.page, borderTopColor: palette.border },
                  ]}
                >
                  {modelOptions.map((opt) => {
                    const selected = (admin.settings?.defaultModel ?? null) === opt.id;
                    return (
                      <Pressable
                        key={opt.id ?? "default"}
                        testID={`machine-model-option-${opt.id ?? "default"}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => {
                          setModelPickerOpen(false);
                          void admin.updateSettings({ defaultModel: opt.id });
                        }}
                        style={[
                          styles.pickerOption,
                          selected && { backgroundColor: palette.selected },
                        ]}
                      >
                        <Text style={[styles.pickerOptionText, { color: palette.ink }]}>
                          {opt.label}
                        </Text>
                        {selected ? <Check size={16} color={palette.accent} /> : null}
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {/* Reasoning Effort Segmented Control */}
              <View
                style={[
                  styles.effortRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                ]}
              >
                <Text style={[styles.rowLabel, { color: palette.ink }]}>Reasoning Effort</Text>
                <View
                  style={[
                    styles.effortSegment,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  {effortOptions.map((effort) => {
                    const selected = (admin.settings?.defaultEffort ?? null) === effort;
                    const key = effort ?? "auto";
                    return (
                      <Pressable
                        key={key}
                        testID={`machine-effort-${key}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        disabled={settingsDisabled}
                        onPress={() => void admin.updateSettings({ defaultEffort: effort })}
                        style={[
                          styles.effortPill,
                          selected && {
                            backgroundColor: palette.card,
                            borderColor: palette.border,
                            borderWidth: StyleSheet.hairlineWidth,
                          },
                          settingsDisabled && styles.disabledRow,
                        ]}
                      >
                        <Text
                          style={[
                            styles.effortPillText,
                            { color: selected ? palette.ink : palette.muted },
                          ]}
                        >
                          {formatEffortLabel(effort)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </Card>
          </View>
        ) : null}

        {/* 2. Local Agent Accounts & Auto-Switch */}
        {admin.accounts && admin.supported !== false ? (
          <View style={styles.section} testID="machine-accounts-section">
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>
                LOCAL AGENT ACCOUNTS
              </Text>
              <Text style={[styles.sectionMeta, { color: palette.faint }]}>
                Keys stay on {hostName}
              </Text>
            </View>

            {admin.accounts.providers.length === 0 ? (
              <Card style={styles.emptyCard}>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  No local agent accounts configured on {hostName}.
                </Text>
              </Card>
            ) : (
              admin.accounts.providers.map((group) => (
                <Card key={group.provider} testID={`account-provider-${group.provider}`}>
                  {admin.accounts!.providers.length > 1 ? (
                    <View
                      style={[
                        styles.providerBanner,
                        { backgroundColor: palette.raised, borderBottomColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.providerBannerText, { color: palette.muted }]}>
                        {formatAgentLabel(group.provider).toUpperCase()}
                      </Text>
                    </View>
                  ) : null}

                  {group.accounts.map((account, index) => {
                    const isDefault =
                      account.isDefault || account.id === group.defaultAccountId;
                    const roomLeft =
                      typeof account.highestUsedPercent === "number" && Number.isFinite(account.highestUsedPercent)
                        ? Math.max(0, Math.round(100 - account.highestUsedPercent))
                        : null;
                    const resetText = formatResetCountdown(account.nextResetAt);
                    const busy = admin.busyAction === `account:${group.provider}`;

                    const metaParts = [
                      account.plan || (account.kind === "apiKey" ? "API Key" : null),
                      roomLeft !== null ? `${roomLeft}% window left` : null,
                      resetText,
                      account.rateLimitStatus === "limited"
                        ? "Rate limited"
                        : account.rateLimitStatus === "near_limit"
                          ? "Near limit"
                          : null,
                    ].filter(Boolean);

                    return (
                      <Pressable
                        key={account.id}
                        testID={`account-row-${account.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${account.label}${isDefault ? ", Default" : ", Set as default"}`}
                        disabled={!admin.canDrive || busy || isDefault}
                        onPress={() =>
                          void admin.setDefaultAccount({
                            provider: group.provider,
                            accountId: account.id,
                          })
                        }
                        style={({ pressed }) => [
                          styles.accountRow,
                          index > 0 && {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: palette.border,
                          },
                          pressed && !isDefault && { backgroundColor: palette.raised },
                        ]}
                      >
                        <View
                          style={[
                            styles.itemIconBox,
                            isDefault
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          {isDefault ? (
                            <UserCheck size={17} color={accentColors.fg} />
                          ) : (
                            <User size={17} color={palette.muted} />
                          )}
                        </View>

                        <View style={styles.flex}>
                          <View style={styles.titleBadgeRow}>
                            <Text numberOfLines={1} style={[styles.rowLabel, { color: palette.ink }]}>
                              {account.label}
                            </Text>
                            {isDefault ? (
                              <View style={[styles.badge, { backgroundColor: accentColors.bg }]}>
                                <Text style={[styles.badgeText, { color: accentColors.fg }]}>
                                  Default
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text numberOfLines={2} style={[styles.rowSub, { color: palette.muted }]}>
                            {metaParts.length > 0
                              ? metaParts.join(" · ")
                              : account.email || "Ready on host"}
                          </Text>
                        </View>

                        {isDefault ? (
                          <Check size={18} color={palette.accent} />
                        ) : admin.canDrive ? (
                          <Text style={[styles.setDefaultText, { color: palette.accent }]}>
                            Set Default
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}

                  {group.autoSwitch.offered ? (
                    <View
                      style={[
                        styles.switchRow,
                        {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <View style={styles.flex}>
                        <Text style={[styles.rowLabel, { color: palette.ink }]}>
                          Auto-Switch on rate limits
                        </Text>
                        <Text style={[styles.rowSub, { color: palette.muted }]}>
                          Fail over to the next ready local account when an agent hits a usage cap.
                        </Text>
                      </View>
                      <Switch
                        testID={`account-autoswitch-${group.provider}`}
                        accessibilityLabel={`Auto-Switch on rate limits for ${formatAgentLabel(group.provider)}`}
                        value={group.autoSwitch.enabled}
                        disabled={
                          !admin.canDrive || admin.busyAction === `autoSwitch:${group.provider}`
                        }
                        onValueChange={(next) =>
                          void admin.setAutoSwitch({
                            provider: group.provider,
                            enabled: next,
                          })
                        }
                        trackColor={{ true: palette.accent }}
                      />
                    </View>
                  ) : null}
                </Card>
              ))
            )}
          </View>
        ) : null}

        {/* 3. Privacy & Capabilities */}
        {admin.supported !== false ? (
          <View style={styles.section} testID="machine-privacy-section">
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>
              PRIVACY &amp; CAPABILITIES
            </Text>

            <Card>
              {/* Data Privacy Mode */}
              {admin.settings ? (
                <View style={styles.switchRow}>
                  <View
                    style={[
                      styles.itemIconBox,
                      { backgroundColor: successColors.bg, borderColor: successColors.border },
                    ]}
                  >
                    <ShieldCheck size={18} color={successColors.fg} />
                  </View>
                  <View style={styles.flex}>
                    <View style={styles.titleBadgeRow}>
                      <Text style={[styles.rowLabel, { color: palette.ink }]}>
                        Data Privacy Mode
                      </Text>
                      {privacyManaged ? (
                        <View
                          testID="data-privacy-managed-badge"
                          style={[styles.badge, { backgroundColor: palette.raised }]}
                        >
                          <Lock size={10} color={palette.muted} />
                          <Text style={[styles.badgeText, { color: palette.muted }]}>Managed</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={[styles.rowSub, { color: palette.muted }]}>
                      {privacyManaged
                        ? "Enforced by your organization policy on this machine."
                        : "Disable diagnostics & metadata telemetry on this machine."}
                    </Text>
                  </View>
                  <Switch
                    testID="machine-data-privacy-switch"
                    accessibilityLabel="Data Privacy Mode"
                    value={Boolean(admin.settings.dataPrivacyMode)}
                    disabled={settingsDisabled || privacyManaged}
                    onValueChange={(next) => void admin.updateSettings({ dataPrivacyMode: next })}
                    trackColor={{ true: palette.accent }}
                  />
                </View>
              ) : null}

              {/* Link to Customizations */}
              <Pressable
                testID="machine-open-customizations-row"
                accessibilityRole="button"
                accessibilityLabel="Customizations, Skills, Plugins, and MCP Servers"
                onPress={() => router.push("/customizations")}
                style={({ pressed }) => [
                  styles.pickerRow,
                  admin.settings && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                  },
                  pressed && { backgroundColor: palette.raised },
                ]}
              >
                <View style={styles.flex}>
                  <Text style={[styles.rowLabel, { color: palette.ink }]}>Customizations</Text>
                  <Text style={[styles.rowSub, { color: palette.muted }]}>
                    Skills, Plugins, and MCP Servers
                  </Text>
                </View>
                <ChevronRight size={18} color={palette.faint} />
              </Pressable>

              {/* Native Codex Toggle */}
              {admin.settings ? (
                <View
                  style={[
                    styles.switchRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                  ]}
                >
                  <View style={styles.flex}>
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>Native Codex</Text>
                    <Text style={[styles.rowSub, { color: palette.muted }]}>
                      Experimental. A more reliable chat for new Codex sessions.
                    </Text>
                  </View>
                  <Switch
                    testID="machine-native-codex-switch"
                    accessibilityLabel="Native Codex"
                    value={admin.settings.nativeCodex}
                    disabled={settingsDisabled}
                    onValueChange={(next) => void admin.updateSettings({ nativeCodex: next })}
                    trackColor={{ true: palette.accent }}
                  />
                </View>
              ) : null}
            </Card>
          </View>
        ) : null}

        {/* 4. Paired Devices & Revoke Confirmation */}
        {admin.devices && admin.supported !== false ? (
          <View style={styles.section} testID="machine-devices-section">
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>
                PAIRED DEVICES · {admin.devices.devices.length}
              </Text>
              <Text style={[styles.sectionMeta, { color: palette.faint }]}>Host access</Text>
            </View>

            <Card>
              {admin.devices.devices.map((device, index) => {
                const isCurrent =
                  device.isCurrent || device.id === admin.devices!.currentDeviceId;
                const confirming = pendingRevokeId === device.id;
                const revoking = admin.busyAction === `device:${device.id}`;
                const seenAgo = formatRelativeTimeAgo(device.lastSeenAt);
                const scopeLabel = device.scope === "driver" ? "Driver" : "Viewer";

                return (
                  <View
                    key={device.id}
                    testID={`paired-device-row-${device.id}`}
                    style={
                      index > 0
                        ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }
                        : undefined
                    }
                  >
                    <View style={styles.deviceRow}>
                      {device.platform === "android" ? (
                        <Tablet size={18} color={isCurrent ? palette.accent : palette.muted} />
                      ) : (
                        <Smartphone size={18} color={isCurrent ? palette.accent : palette.muted} />
                      )}

                      <View style={styles.flex}>
                        <View style={styles.titleBadgeRow}>
                          <Text numberOfLines={1} style={[styles.rowLabel, { color: palette.ink }]}>
                            {device.name}
                          </Text>
                          {isCurrent ? (
                            <View
                              testID={`device-current-badge-${device.id}`}
                              style={[styles.badge, { backgroundColor: accentColors.bg }]}
                            >
                              <Text style={[styles.badgeText, { color: accentColors.fg }]}>
                                This phone
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <Text
                          style={[
                            styles.rowSub,
                            { color: isCurrent ? palette.success : palette.muted },
                          ]}
                        >
                          {scopeLabel}
                          {isCurrent
                            ? " · Connected now"
                            : seenAgo
                              ? ` · Last seen ${seenAgo}`
                              : ""}
                        </Text>
                      </View>

                      {!isCurrent ? (
                        <Pressable
                          testID={`device-revoke-button-${device.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={`Revoke ${device.name}`}
                          disabled={!admin.canDrive || revoking}
                          onPress={() => setPendingRevokeId(confirming ? null : device.id)}
                          style={({ pressed }) => [
                            styles.revokePill,
                            {
                              backgroundColor: dangerColors.bg,
                              opacity: !admin.canDrive || revoking ? 0.45 : pressed ? 0.72 : 1,
                            },
                          ]}
                        >
                          <Text style={[styles.revokePillText, { color: dangerColors.fg }]}>
                            Revoke
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>

                    {/* Inline Revoke Confirmation */}
                    {confirming && !isCurrent ? (
                      <View
                        testID={`device-revoke-confirm-${device.id}`}
                        style={[
                          styles.confirmBox,
                          {
                            backgroundColor: dangerColors.bg,
                            borderTopColor: dangerColors.border,
                          },
                        ]}
                      >
                        <View style={styles.confirmHeader}>
                          <ShieldOff size={17} color={dangerColors.fg} />
                          <View style={styles.flex}>
                            <Text style={[styles.confirmTitle, { color: dangerColors.fg }]}>
                              Revoke “{device.name}”?
                            </Text>
                            <Text style={[styles.confirmBody, { color: palette.ink }]}>
                              Immediately disconnects its tunnel and clears its {scopeLabel} access on{" "}
                              {hostName}. It will need a new pairing code to reconnect.
                            </Text>
                          </View>
                        </View>
                        <View style={styles.confirmButtons}>
                          <Pressable
                            testID={`device-revoke-cancel-${device.id}`}
                            accessibilityRole="button"
                            onPress={() => setPendingRevokeId(null)}
                            style={[
                              styles.confirmBtn,
                              { backgroundColor: palette.card, borderColor: palette.border },
                            ]}
                          >
                            <Text style={[styles.confirmBtnText, { color: palette.ink }]}>
                              Cancel
                            </Text>
                          </Pressable>
                          <Pressable
                            testID={`device-revoke-submit-${device.id}`}
                            accessibilityRole="button"
                            disabled={revoking}
                            onPress={() => void handleConfirmRevoke(device.id)}
                            style={[
                              styles.confirmBtn,
                              {
                                backgroundColor: dangerColors.bg,
                                borderColor: dangerColors.border,
                                opacity: revoking ? 0.6 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.confirmBtnText, { color: dangerColors.fg }]}>
                              {revoking ? "Revoking…" : "Revoke Device"}
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </Card>
          </View>
        ) : null}

        {/* 5. Host App Updates */}
        {updater && updaterMeta && admin.supported !== false ? (
          <View style={styles.section} testID="machine-updater-section">
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>HOST APP UPDATES</Text>

            <Card style={styles.updaterCard}>
              <View style={styles.updaterHeader}>
                <View style={styles.flex}>
                  <View style={styles.titleBadgeRow}>
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>
                      TerminalX Desktop
                    </Text>
                    <View
                      style={[
                        styles.badge,
                        { backgroundColor: hostAdminTone(palette, updaterMeta.tone).bg },
                      ]}
                    >
                      <Text
                        style={[
                          styles.badgeText,
                          { color: hostAdminTone(palette, updaterMeta.tone).fg },
                        ]}
                      >
                        {updaterMeta.label}
                      </Text>
                    </View>
                  </View>
                  <Text style={[styles.rowSub, { color: palette.muted }]}>
                    Installed v{updater.currentVersion}
                    {updater.channel ? ` · ${updater.channel} channel` : ""}
                    {updater.lastCheckedAt
                      ? ` · Checked ${formatRelativeTimeAgo(updater.lastCheckedAt) ?? ""}`
                      : ""}
                  </Text>
                  {updater.error ? (
                    <Text style={[styles.rowSub, { color: palette.danger }]}>{updater.error}</Text>
                  ) : null}
                </View>
                <DownloadCloud size={20} color={infoColors.fg} />
              </View>

              {confirmInstallOpen && updaterMeta.canInstall ? (
                <View
                  testID="updater-install-confirm"
                  style={[
                    styles.confirmBox,
                    styles.updaterConfirmBox,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Text style={[styles.confirmTitle, { color: palette.ink }]}>
                    Install TerminalX v{updater.availableVersion} on {hostName}?
                  </Text>
                  <Text style={[styles.confirmBody, { color: palette.muted }]}>
                    TerminalX Desktop will restart to apply the update. Active phone connections will reconnect automatically.
                  </Text>
                  <View style={styles.confirmButtons}>
                    <Pressable
                      testID="updater-install-cancel"
                      accessibilityRole="button"
                      onPress={() => setConfirmInstallOpen(false)}
                      style={[
                        styles.confirmBtn,
                        { backgroundColor: palette.card, borderColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.confirmBtnText, { color: palette.ink }]}>Cancel</Text>
                    </Pressable>
                    <Pressable
                      testID="updater-install-submit"
                      accessibilityRole="button"
                      disabled={admin.busyAction === "updater:install"}
                      onPress={() => void handleConfirmInstallUpdate()}
                      style={[
                        styles.confirmBtn,
                        {
                          backgroundColor: palette.accent,
                          borderColor: palette.accent,
                          opacity: admin.busyAction === "updater:install" ? 0.6 : 1,
                        },
                      ]}
                    >
                      <Text style={[styles.confirmBtnText, { color: palette.accentInk }]}>
                        {admin.busyAction === "updater:install"
                          ? "Installing…"
                          : "Install & Restart"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={styles.updaterActions}>
                  {updaterMeta.canInstall ? (
                    <Pressable
                      testID="updater-install-button"
                      accessibilityRole="button"
                      accessibilityLabel="Install Update"
                      disabled={!admin.canDrive || admin.busyAction === "updater:install"}
                      onPress={() => setConfirmInstallOpen(true)}
                      style={({ pressed }) => [
                        styles.updaterPrimaryBtn,
                        {
                          backgroundColor: palette.accent,
                          opacity:
                            !admin.canDrive || admin.busyAction === "updater:install"
                              ? 0.45
                              : pressed
                                ? 0.78
                                : 1,
                        },
                      ]}
                    >
                      <ArrowUpCircle size={16} color={palette.accentInk} />
                      <Text style={[styles.updaterPrimaryText, { color: palette.accentInk }]}>
                        Install Update
                      </Text>
                    </Pressable>
                  ) : null}

                  <Pressable
                    testID="updater-check-button"
                    accessibilityRole="button"
                    accessibilityLabel="Check for updates"
                    disabled={admin.busyAction === "updater"}
                    onPress={() => void admin.checkUpdates({ checkNow: true })}
                    style={({ pressed }) => [
                      styles.updaterSecondaryBtn,
                      !updaterMeta.canInstall && styles.flex,
                      {
                        backgroundColor: palette.raised,
                        borderColor: palette.border,
                        opacity: admin.busyAction === "updater" ? 0.5 : pressed ? 0.75 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.updaterSecondaryText, { color: palette.ink }]}>
                      {admin.busyAction === "updater" ? "Checking…" : "Check"}
                    </Text>
                  </Pressable>
                </View>
              )}
            </Card>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 18, fontWeight: "700", letterSpacing: -0.3 },
  subtitleRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  subtitle: { fontSize: 12.5, flex: 1 },
  versionBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  versionBadgeText: { fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  content: { padding: 16, gap: 16 },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
  },
  sectionTitle: { fontSize: 12, fontWeight: "600", letterSpacing: 0.7, paddingHorizontal: 4 },
  sectionMeta: { fontSize: 12, paddingHorizontal: 4 },
  emptyCard: { padding: 14 },
  pickerRow: {
    minHeight: 52,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  disabledRow: { opacity: 0.5 },
  rowLabel: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  rowValueWrap: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "56%", flexShrink: 1 },
  rowValue: { fontSize: 14, flexShrink: 1 },
  rowSub: { fontSize: 12.5, lineHeight: 18, marginTop: 2 },
  inlinePicker: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  pickerOption: {
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pickerOptionText: { flex: 1, fontSize: 14, fontWeight: "500" },
  effortRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
  },
  effortSegment: {
    padding: 3,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 2,
  },
  effortPill: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  effortPillText: { fontSize: 12.5, fontWeight: "600" },
  providerBanner: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  providerBannerText: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6 },
  accountRow: {
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  itemIconBox: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  titleBadgeRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  badgeText: { fontSize: 11, fontWeight: "600" },
  setDefaultText: { fontSize: 12.5, fontWeight: "600" },
  switchRow: {
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  deviceRow: {
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  revokePill: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  revokePillText: { fontSize: 12.5, fontWeight: "600" },
  confirmBox: {
    padding: 14,
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  updaterConfirmBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  confirmHeader: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  confirmTitle: { fontSize: 14.5, fontWeight: "600" },
  confirmBody: { fontSize: 12.5, lineHeight: 18, marginTop: 2 },
  confirmButtons: { flexDirection: "row", gap: 8 },
  confirmBtn: {
    flex: 1,
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmBtnText: { fontSize: 13.5, fontWeight: "600", textAlign: "center" },
  updaterCard: { padding: 14, gap: 12 },
  updaterHeader: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  updaterActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  updaterPrimaryBtn: {
    flex: 1,
    minHeight: 42,
    paddingHorizontal: 14,
    borderRadius: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  updaterPrimaryText: { fontSize: 14, fontWeight: "600" },
  updaterSecondaryBtn: {
    minHeight: 42,
    paddingHorizontal: 14,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  updaterSecondaryText: { fontSize: 13.5, fontWeight: "600" },
});

export default withTextSizePage(ConnectedMachineSettingsScreen);
