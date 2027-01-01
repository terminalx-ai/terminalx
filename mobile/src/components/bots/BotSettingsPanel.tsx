import { typography } from "@mobile/ui/typography";
import { useEffect, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import {
  ArrowRightLeft,
  Check,
  Copy,
  Hash,
  Moon,
  Send,
  SlidersHorizontal,
  Trash2,
} from "lucide-react-native";
import type { Bot } from "@mobile/data/bots";
import type {
  BotPatch,
  BotQuietHours,
  BotsChatAppUpdateParams,
  BotsChatAppsResult,
  BotsDeleteResult,
  BotsMoveResult,
  BotsQuietHoursResult,
  BotsSpendResult,
  BotsUpdateResult,
  ChatAppService,
  PhoneChatAppServiceView,
  RpcMutationResult,
} from "@mobile/data/host-api";
import { formatSpendUsd, validateQuietHours } from "@mobile/data/use-bots-manage";
import { Button, Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { BotToggleSwitch, MONO_FONT } from "./BotToggleSwitch";
import { runsOnLabel } from "./helpers";

export interface MoveTargetOption {
  destination: string;
  label: string;
  detail: string;
}

export interface BotSettingsPanelProps {
  bot: Bot;
  spend: BotsSpendResult | null;
  quietHours: BotQuietHours | null;
  chatApps: BotsChatAppsResult | null;
  moveTargets: readonly MoveTargetOption[];
  canDrive: boolean;
  connected: boolean;
  mutating: boolean;
  onSetQuietHours(
    next: BotQuietHours | null,
  ): Promise<RpcMutationResult<BotsQuietHoursResult>>;
  onChatAppUpdate(
    params: BotsChatAppUpdateParams,
  ): Promise<RpcMutationResult<BotsChatAppsResult>>;
  onUpdateBot(patch: BotPatch): Promise<RpcMutationResult<BotsUpdateResult>>;
  onMoveBot(destination: string): Promise<RpcMutationResult<BotsMoveResult>>;
  onDeleteBot(): Promise<RpcMutationResult<BotsDeleteResult>>;
  onDeleted?: () => void;
  onAfterChange?: () => void;
}

const ACCESS_OPTIONS = [
  { key: "full", label: "Full access" },
  { key: "askOutward", label: "Ask outward" },
  { key: "readReport", label: "Read & report" },
] as const;

const SERVICE_META: Record<ChatAppService, { label: string; hint: string }> = {
  slack: { label: "Slack", hint: "Replies in the thread it was asked in" },
  telegram: { label: "Telegram", hint: "Direct or group chat with your bot" },
};

/**
 * Bot Settings panel: per-bot Spend summary, Quiet Hours editor, Slack/Telegram chat-app
 * bridges (strictly token-free), plus Edit, Move, and Delete Bot (38.01 & 38.04).
 */
export function BotSettingsPanel({
  bot,
  spend,
  quietHours,
  chatApps,
  moveTargets,
  canDrive,
  connected,
  mutating,
  onSetQuietHours,
  onChatAppUpdate,
  onUpdateBot,
  onMoveBot,
  onDeleteBot,
  onDeleted,
  onAfterChange,
}: BotSettingsPanelProps) {
  const { palette } = useTheme();
  const controlsDisabled = !canDrive || !connected || mutating;

  // Quiet hours state
  const [qhEnabled, setQhEnabled] = useState(Boolean(quietHours));
  const [qhFrom, setQhFrom] = useState(quietHours?.from ?? "22:00");
  const [qhTo, setQhTo] = useState(quietHours?.to ?? "07:30");
  const [qhError, setQhError] = useState<string | null>(null);
  const [qhSaved, setQhSaved] = useState(false);

  useEffect(() => {
    setQhEnabled(Boolean(quietHours));
    if (quietHours) {
      setQhFrom(quietHours.from);
      setQhTo(quietHours.to);
    }
  }, [quietHours]);

  // Edit bot identity/runtime state
  const [name, setName] = useState(bot.name);
  const [roleTitle, setRoleTitle] = useState(bot.roleTitle);
  const [model, setModel] = useState(bot.model);
  const [access, setAccess] = useState<string>(bot.access);
  const [editError, setEditError] = useState<string | null>(null);
  const [editSaved, setEditSaved] = useState(false);

  useEffect(() => {
    setName(bot.name);
    setRoleTitle(bot.roleTitle);
    setModel(bot.model);
    setAccess(bot.access);
  }, [bot.name, bot.roleTitle, bot.model, bot.access]);

  // Move / Delete state
  const [moveOpen, setMoveOpen] = useState(false);
  const [customDestination, setCustomDestination] = useState("");
  const [moveFeedback, setMoveFeedback] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const botSpendEntry = spend?.bots.find((entry) => entry.botId === bot.id);
  const botUsd = botSpendEntry?.usd ?? spend?.totalUsd ?? 0;
  const fleetTotalUsd = spend?.totalUsd ?? botUsd;
  const sharePct =
    fleetTotalUsd > 0 ? Math.min(100, Math.round((botUsd / fleetTotalUsd) * 100)) : 0;

  const saveQuietHours = async (enabled: boolean, from: string, to: string) => {
    setQhError(null);
    setQhSaved(false);
    const next: BotQuietHours | null = enabled ? { from: from.trim(), to: to.trim() } : null;
    const validation = validateQuietHours(next);
    if (validation) {
      setQhError(validation);
      return;
    }
    const res = await onSetQuietHours(next);
    if (!res.ok) {
      setQhError(res.message);
      return;
    }
    setQhSaved(true);
    onAfterChange?.();
  };

  const toggleAlsoSends = async (service: ChatAppService, nextOn: boolean) => {
    setChatError(null);
    const current = new Set(chatApps?.alsoSendsTo ?? []);
    if (nextOn) current.add(service);
    else current.delete(service);
    const res = await onChatAppUpdate({
      id: bot.id,
      action: "alsoSends",
      services: [...current],
    });
    if (!res.ok) setChatError(res.message);
  };

  const requestLinkCode = async (service: ChatAppService) => {
    setChatError(null);
    const res = await onChatAppUpdate({ id: bot.id, action: "link", service });
    if (!res.ok) setChatError(res.message);
  };

  const unlinkChat = async (service: ChatAppService, chat: string) => {
    setChatError(null);
    const res = await onChatAppUpdate({ id: bot.id, action: "unlink", service, chat });
    if (!res.ok) setChatError(res.message);
  };

  const disconnectService = async (service: ChatAppService) => {
    setChatError(null);
    const res = await onChatAppUpdate({ id: bot.id, action: "disconnect", service });
    if (!res.ok) setChatError(res.message);
  };

  const copyMadeCode = (code: string) => {
    void Clipboard.setStringAsync(code)
      .then(() => {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
      })
      .catch(() => undefined);
  };

  const saveBotProfile = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setEditError("Bot name is required.");
      return;
    }
    setEditError(null);
    setEditSaved(false);
    const res = await onUpdateBot({
      name: cleanName,
      roleTitle: roleTitle.trim() || bot.roleTitle,
      model: model.trim(),
      access,
      ifModified: bot.modified || undefined,
    });
    if (!res.ok) {
      setEditError(res.message);
      return;
    }
    setEditSaved(true);
    onAfterChange?.();
  };

  const performMove = async (destination: string) => {
    const clean = destination.trim();
    if (!clean) return;
    setMoveFeedback(null);
    const res = await onMoveBot(clean);
    if (!res.ok) {
      setMoveFeedback(res.message);
      return;
    }
    setMoveOpen(false);
    setCustomDestination("");
    setMoveFeedback(`Moved ${bot.name} to ${clean}.`);
    onAfterChange?.();
  };

  const performDelete = async () => {
    const res = await onDeleteBot();
    if (!res.ok) {
      Alert.alert(`Could not delete ${bot.name}`, res.message);
      return;
    }
    onDeleted?.();
  };

  const services: PhoneChatAppServiceView[] =
    chatApps?.services && chatApps.services.length > 0
      ? chatApps.services
      : [
          {
            service: "slack",
            connected: false,
            state: "off",
            why: null,
            account: null,
            links: [],
            code: null,
          },
          {
            service: "telegram",
            connected: false,
            state: "off",
            why: null,
            account: null,
            links: [],
            code: null,
          },
        ];

  return (
    <View testID="bot-settings-panel" style={styles.root}>
      {/* 1. Per-Bot Spend Summary Card */}
      <View style={styles.section}>
        <View style={styles.sectionHead}>
          <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
            {`Spend · ${bot.name}`}
          </Text>
          <Text style={[styles.hint, { color: palette.faint }]}>
            Informational · No hard cap
          </Text>
        </View>
        <Card testID="bot-spend-card" style={styles.cardPad}>
          <View style={styles.spendGrid}>
            <View style={[styles.spendCell, { backgroundColor: palette.raised }]}>
              <Text style={[styles.spendLabel, { color: palette.muted }]}>Today</Text>
              <Text testID="bot-spend-today" style={[styles.spendValue, { color: palette.ink }]}>
                {formatSpendUsd(botUsd)}
              </Text>
              <Text style={[styles.spendSub, { color: palette.faint }]}>
                {spend?.day || "Current day"}
              </Text>
            </View>
            <View style={[styles.spendCell, { backgroundColor: palette.raised }]}>
              <Text style={[styles.spendLabel, { color: palette.muted }]}>Team total</Text>
              <Text style={[styles.spendValue, { color: palette.ink }]}>
                {formatSpendUsd(fleetTotalUsd)}
              </Text>
              <Text style={[styles.spendSub, { color: palette.faint }]}>
                {fleetTotalUsd > 0 ? `${sharePct}% this bot` : "No spend yet"}
              </Text>
            </View>
          </View>
        </Card>
      </View>

      {/* 2. Quiet Hours Editor */}
      <View style={styles.section}>
        <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
          Quiet hours
        </Text>
        <Card testID="bot-quiet-hours-card" style={styles.cardPad}>
          <View style={styles.rowBetween}>
            <View style={styles.iconTitleRow}>
              <Moon size={16} color={palette.accent} />
              <View style={styles.flex1}>
                <Text style={[styles.rowTitle, { color: palette.ink }]}>Quiet hours</Text>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  Holds non-urgent duty runs locally
                </Text>
              </View>
            </View>
            <BotToggleSwitch
              testID="quiet-hours-toggle"
              label="Enable quiet hours"
              value={qhEnabled}
              disabled={controlsDisabled}
              onValueChange={(next) => {
                setQhEnabled(next);
                setQhError(null);
                setQhSaved(false);
                if (!next) {
                  void saveQuietHours(false, qhFrom, qhTo);
                }
              }}
            />
          </View>

          {qhEnabled ? (
            <View style={styles.qhInputsRow}>
              <View style={styles.qhField}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>From (HH:MM)</Text>
                <TextInput
                  testID="quiet-hours-from"
                  accessibilityLabel="Quiet hours start time"
                  value={qhFrom}
                  onChangeText={(text) => {
                    setQhFrom(text);
                    setQhError(null);
                    setQhSaved(false);
                  }}
                  placeholder="22:00"
                  placeholderTextColor={palette.faint}
                  editable={!controlsDisabled}
                  style={[
                    styles.monoInput,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
              </View>
              <View style={styles.qhField}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>To (HH:MM)</Text>
                <TextInput
                  testID="quiet-hours-to"
                  accessibilityLabel="Quiet hours end time"
                  value={qhTo}
                  onChangeText={(text) => {
                    setQhTo(text);
                    setQhError(null);
                    setQhSaved(false);
                  }}
                  placeholder="07:30"
                  placeholderTextColor={palette.faint}
                  editable={!controlsDisabled}
                  style={[
                    styles.monoInput,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
              </View>
            </View>
          ) : null}

          {qhError ? (
            <Text testID="quiet-hours-error" style={[styles.errorText, { color: palette.danger }]}>
              {qhError}
            </Text>
          ) : null}
          {qhSaved ? (
            <Text testID="quiet-hours-saved" style={[styles.savedText, { color: palette.success }]}>
              Quiet hours updated.
            </Text>
          ) : null}

          {canDrive && qhEnabled ? (
            <Button
              testID="quiet-hours-save"
              label="Save quiet hours"
              size="small"
              disabled={controlsDisabled}
              onPress={() => void saveQuietHours(true, qhFrom, qhTo)}
            />
          ) : null}
        </Card>
      </View>

      {/* 3. Slack & Telegram Chat-App Bridges (never exposing tokens) */}
      <View style={styles.section}>
        <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
          Chat apps · Slack and Telegram
        </Text>
        {chatError ? (
          <Text style={[styles.errorText, { color: palette.danger }]}>{chatError}</Text>
        ) : null}
        <Card testID="bot-chat-apps-card">
          {services.map((svc, idx) => {
            const meta = SERVICE_META[svc.service] ?? {
              label: svc.service,
              hint: "Chat bridge",
            };
            const alsoSendsOn = (chatApps?.alsoSendsTo ?? []).includes(svc.service);
            const stateTone =
              svc.state === "connected"
                ? palette.success
                : svc.state === "failing"
                  ? palette.danger
                  : svc.state === "connecting" || svc.code
                    ? palette.warning
                    : palette.muted;
            const stateLabel =
              svc.state === "connected"
                ? "Connected"
                : svc.state === "failing"
                  ? "Failing"
                  : svc.code
                    ? "Code waiting"
                    : svc.state === "connecting"
                      ? "Connecting"
                      : "Not connected";
            const madeForService =
              chatApps?.made && chatApps.made.service === svc.service ? chatApps.made : null;

            return (
              <View
                key={svc.service}
                testID={`chat-app-${svc.service}`}
                style={[
                  styles.chatRow,
                  idx > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.iconTitleRow}>
                    <View
                      style={[
                        styles.svcIcon,
                        {
                          backgroundColor:
                            svc.service === "slack"
                              ? "transparent"
                              : "transparent",
                        },
                      ]}
                    >
                      {svc.service === "slack" ? (
                        <Hash size={16} color={palette.success} />
                      ) : (
                        <Send size={15} color={palette.info} />
                      )}
                    </View>
                    <View style={styles.flex1}>
                      <View style={styles.badgeRow}>
                        <Text style={[styles.rowTitle, { color: palette.ink }]}>{meta.label}</Text>
                        <View style={[styles.pill]}>
                          <Text style={[styles.pillText, { color: stateTone }]}>{stateLabel}</Text>
                        </View>
                      </View>
                      <Text numberOfLines={2} style={[styles.rowSub, { color: palette.muted }]}>
                        {svc.account?.name
                          ? `${svc.account.name}${svc.links.length ? ` · ${svc.links.map((l) => l.name).join(", ")}` : ""}`
                          : svc.why || meta.hint}
                      </Text>
                    </View>
                  </View>

                  <BotToggleSwitch
                    testID={`chat-app-also-sends-${svc.service}`}
                    label={`Also send duty reports to ${meta.label}`}
                    value={alsoSendsOn}
                    disabled={controlsDisabled || !svc.connected}
                    onValueChange={(next) => void toggleAlsoSends(svc.service, next)}
                  />
                </View>

                {madeForService ? (
                  <View
                    testID={`chat-app-code-${svc.service}`}
                    style={[
                      styles.codeBox,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <View style={styles.flex1}>
                      <Text style={[styles.codeLabel, { color: palette.muted }]}>
                        One-time link code
                      </Text>
                      <Text style={[styles.codeText, { color: palette.ink }]}>
                        {madeForService.code}
                      </Text>
                    </View>
                    <Pressable hitSlop={5}
                      testID={`chat-app-copy-${svc.service}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Copy ${meta.label} link code`}
                      onPress={() => copyMadeCode(madeForService.code)}
                      style={[styles.chipBtn, { backgroundColor: palette.card }]}
                    >
                      {copiedCode ? (
                        <Check size={13} color={palette.success} />
                      ) : (
                        <Copy size={13} color={palette.ink} />
                      )}
                      <Text style={[styles.chipBtnText, { color: palette.ink }]}>
                        {copiedCode ? "Copied" : "Copy"}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {svc.links.length > 0 && canDrive ? (
                  <View style={styles.linksWrap}>
                    {svc.links.map((link) => (
                      <View
                        key={link.chat}
                        style={[
                          styles.linkRow,
                          { backgroundColor: palette.raised, borderColor: palette.border },
                        ]}
                      >
                        <Text numberOfLines={1} style={[styles.linkName, { color: palette.ink }]}>
                          {link.name}
                        </Text>
                        <Pressable
                          testID={`chat-app-unlink-${svc.service}-${link.chat}`}
                          accessibilityRole="button"
                          disabled={controlsDisabled}
                          onPress={() => void unlinkChat(svc.service, link.chat)}
                        >
                          <Text style={[styles.unlinkText, { color: palette.danger }]}>Unlink</Text>
                        </Pressable>
                      </View>
                    ))}
                  </View>
                ) : null}

                {canDrive ? (
                  <View style={styles.chatActions}>
                    {svc.connected ? (
                      <>
                        <Pressable hitSlop={5}
                          testID={`chat-app-link-${svc.service}`}
                          accessibilityRole="button"
                          disabled={controlsDisabled}
                          onPress={() => void requestLinkCode(svc.service)}
                          style={[styles.chipBtn, { backgroundColor: palette.raised }]}
                        >
                          <Text style={[styles.chipBtnText, { color: palette.ink }]}>
                            Generate link code
                          </Text>
                        </Pressable>
                        <Pressable hitSlop={5}
                          testID={`chat-app-disconnect-${svc.service}`}
                          accessibilityRole="button"
                          disabled={controlsDisabled}
                          onPress={() => void disconnectService(svc.service)}
                          style={[styles.chipBtn, { backgroundColor: `${palette.danger}1f` }]}
                        >
                          <Text style={[styles.chipBtnText, { color: palette.danger }]}>
                            Disconnect
                          </Text>
                        </Pressable>
                      </>
                    ) : (
                      <Text style={[styles.tokenSafeNote, { color: palette.faint }]}>
                        Connect credentials on your computer; link status &amp; routing sync here without exposing tokens.
                      </Text>
                    )}
                  </View>
                ) : null}
              </View>
            );
          })}
        </Card>
      </View>

      {/* 4. Edit, Move & Delete Bot */}
      {canDrive ? (
        <View style={styles.section}>
          <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
            Bot configuration
          </Text>
          <Card style={styles.cardPad}>
            <View style={styles.iconTitleRow}>
              <SlidersHorizontal size={16} color={palette.ink} />
              <Text style={[styles.rowTitle, { color: palette.ink }]}>Edit bot settings</Text>
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Bot name</Text>
              <TextInput
                testID="edit-bot-name"
                accessibilityLabel="Bot name"
                value={name}
                onChangeText={(next) => {
                  setName(next);
                  setEditError(null);
                  setEditSaved(false);
                }}
                editable={!controlsDisabled}
                style={[
                  styles.textInput,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    color: palette.ink,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Role title</Text>
              <TextInput
                testID="edit-bot-role-title"
                accessibilityLabel="Bot role title"
                value={roleTitle}
                onChangeText={(next) => {
                  setRoleTitle(next);
                  setEditSaved(false);
                }}
                editable={!controlsDisabled}
                style={[
                  styles.textInput,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    color: palette.ink,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                Model override (blank = default)
              </Text>
              <TextInput
                testID="edit-bot-model"
                accessibilityLabel="Bot model override"
                value={model}
                onChangeText={(next) => {
                  setModel(next);
                  setEditSaved(false);
                }}
                placeholder="e.g. claude-sonnet-4-6"
                placeholderTextColor={palette.faint}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!controlsDisabled}
                style={[
                  styles.monoInput,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    color: palette.ink,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Access mode</Text>
              <View style={styles.accessRow}>
                {ACCESS_OPTIONS.map((opt) => {
                  const selected = access === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      testID={`edit-bot-access-${opt.key}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      disabled={controlsDisabled}
                      onPress={() => {
                        setAccess(opt.key);
                        setEditSaved(false);
                      }}
                      style={[
                        styles.accessChip,
                        {
                          backgroundColor: selected ? palette.accent : palette.raised,
                          borderColor: selected ? palette.accent : palette.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.accessChipText,
                          { color: selected ? palette.accentInk : palette.ink },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {editError ? (
              <Text style={[styles.errorText, { color: palette.danger }]}>{editError}</Text>
            ) : null}
            {editSaved ? (
              <Text testID="edit-bot-saved" style={[styles.savedText, { color: palette.success }]}>
                Settings saved.
              </Text>
            ) : null}

            <Button
              testID="edit-bot-save"
              label="Save bot settings"
              size="small"
              disabled={controlsDisabled}
              onPress={() => void saveBotProfile()}
            />
          </Card>

          {/* Move bot to another host */}
          <Card style={styles.cardPad}>
            <Pressable
              testID="move-bot-toggle"
              accessibilityRole="button"
              onPress={() => setMoveOpen((prev) => !prev)}
              style={styles.rowBetween}
            >
              <View style={styles.iconTitleRow}>
                <ArrowRightLeft size={16} color={palette.info} />
                <View style={styles.flex1}>
                  <Text style={[styles.rowTitle, { color: palette.ink }]}>
                    Move bot to another host
                  </Text>
                  <Text style={[styles.rowSub, { color: palette.muted }]}>
                    {`Currently on ${runsOnLabel(bot.runsOn, moveTargets)}`}
                  </Text>
                </View>
              </View>
              <Text style={[styles.toggleLabel, { color: palette.accent }]}>
                {moveOpen ? "Close" : "Choose"}
              </Text>
            </Pressable>

            {moveFeedback ? (
              <Text testID="move-bot-feedback" style={[styles.rowSub, { color: palette.info }]}>
                {moveFeedback}
              </Text>
            ) : null}

            {moveOpen ? (
              <View testID="move-bot-options" style={styles.moveWrap}>
                {moveTargets.map((target) => {
                  const isCurrent = target.destination === bot.runsOn;
                  return (
                    <Pressable
                      key={target.destination}
                      testID={`move-target-${target.destination}`}
                      accessibilityRole="button"
                      disabled={controlsDisabled || isCurrent}
                      onPress={() => void performMove(target.destination)}
                      style={[
                        styles.targetRow,
                        {
                          backgroundColor: palette.raised,
                          borderColor: palette.border,
                          opacity: isCurrent ? 0.5 : 1,
                        },
                      ]}
                    >
                      <View style={styles.flex1}>
                        <Text style={[styles.targetLabel, { color: palette.ink }]}>
                          {target.label}
                        </Text>
                        <Text style={[styles.targetSub, { color: palette.muted }]}>
                          {isCurrent ? "Current host" : target.detail}
                        </Text>
                      </View>
                      {!isCurrent ? (
                        <Text style={[styles.toggleLabel, { color: palette.accent }]}>Move</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
                <View style={styles.customMoveRow}>
                  <TextInput
                    testID="move-bot-custom-input"
                    accessibilityLabel="Custom destination"
                    value={customDestination}
                    onChangeText={setCustomDestination}
                    placeholder="cloud:org:workspace or machine:id"
                    placeholderTextColor={palette.faint}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.monoInput,
                      styles.flex1,
                      {
                        backgroundColor: palette.raised,
                        borderColor: palette.border,
                        color: palette.ink,
                      },
                    ]}
                  />
                  <Button
                    testID="move-bot-custom-submit"
                    label="Move"
                    size="small"
                    disabled={controlsDisabled || !customDestination.trim()}
                    onPress={() => void performMove(customDestination)}
                  />
                </View>
              </View>
            ) : null}
          </Card>

          {/* Delete Bot */}
          <Card
            style={[
              styles.cardPad,
              {
                backgroundColor: `${palette.danger}14`,
                borderColor: `${palette.danger}55`,
              },
            ]}
          >
            <View style={styles.iconTitleRow}>
              <Trash2 size={16} color={palette.danger} />
              <View style={styles.flex1}>
                <Text style={[styles.rowTitle, { color: palette.danger }]}>
                  {`Delete ${bot.name}`}
                </Text>
                <Text style={[styles.rowSub, { color: palette.ink }]}>
                  Stops scheduled duties and removes this bot’s role, memory, and workspace config. Existing chat transcripts remain readable.
                </Text>
              </View>
            </View>
            {deleteConfirm ? (
              <View testID="delete-bot-confirm-panel" style={styles.confirmRow}>
                <Button
                  testID="delete-bot-cancel"
                  label="Cancel"
                  kind="secondary"
                  size="small"
                  onPress={() => setDeleteConfirm(false)}
                  style={styles.flex1}
                />
                <Button
                  testID="delete-bot-confirm"
                  label={`Delete ${bot.name}`}
                  kind="danger"
                  size="small"
                  disabled={controlsDisabled}
                  onPress={() => void performDelete()}
                  style={styles.flex1}
                />
              </View>
            ) : (
              <Button
                testID="delete-bot-trigger"
                label={`Delete ${bot.name}…`}
                kind="danger"
                size="small"
                disabled={controlsDisabled}
                onPress={() => setDeleteConfirm(true)}
              />
            )}
          </Card>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 16 },
  section: { gap: 8 },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
    gap: 8,
  },
  sectionHeader: { ...typography.support, fontWeight: "600", marginLeft: 4 },
  hint: { ...typography.support },
  cardPad: { padding: 14, gap: 12 },
  spendGrid: { flexDirection: "row", gap: 10 },
  spendCell: { flex: 1, borderRadius: 12, padding: 12, gap: 4 },
  spendLabel: { ...typography.support },
  spendValue: {
    fontSize: 20,
    fontWeight: "600",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  spendSub: { ...typography.support },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  iconTitleRow: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  flex1: { flex: 1 },
  rowTitle: { ...typography.body, fontWeight: "600" },
  rowSub: { ...typography.support },
  qhInputsRow: { flexDirection: "row", gap: 10 },
  qhField: { flex: 1, gap: 4 },
  fieldGroup: { gap: 4 },
  fieldLabel: { ...typography.support, fontWeight: "500" },
  textInput: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  monoInput: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
    fontFamily: MONO_FONT,
  },
  errorText: { ...typography.body },
  savedText: { ...typography.body, fontWeight: "500" },
  chatRow: { padding: 14, gap: 10 },
  svcIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  pill: {  },
  pillText: { ...typography.support, fontWeight: "600" },
  codeBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
  },
  codeLabel: { ...typography.code },
  codeText: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  chipBtnText: { ...typography.support, fontWeight: "600" },
  linksWrap: { gap: 6 },
  linkRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  linkName: { ...typography.body, flex: 1 },
  unlinkText: { ...typography.support, fontWeight: "600" },
  chatActions: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  tokenSafeNote: { ...typography.support },
  accessRow: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  accessChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  accessChipText: { ...typography.body, fontWeight: "600" },
  toggleLabel: { ...typography.body, fontWeight: "600" },
  moveWrap: { gap: 8 },
  targetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  targetLabel: { ...typography.body, fontWeight: "600" },
  targetSub: { ...typography.support },
  customMoveRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  confirmRow: { flexDirection: "row", gap: 8 },
});
