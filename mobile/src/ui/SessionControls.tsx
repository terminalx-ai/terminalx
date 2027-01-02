import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, Star, Zap } from "lucide-react-native";
import { BYPASS_MODE, PERMISSION_MODES, bypassEffect, effortChoices, EFFORT_LABEL, modelForTab, type ModelInfo } from "@terminalx/portable/agentSettings";
import type { ContextMode } from "@terminalx/portable/continuation";
import type { AgentEvent } from "@terminalx/portable/events";
import type { DeviceScope, ModelLoadoutSlot, NewTabSettings, TabControls } from "../data/host-api";
import { continueHere, continueInNewTab, oneAtATime, recoveryState, resendLast, resumeLogDetail, retrySafely, settingsView, type ResumeFailure, type ResumeResult } from "../data/session-controls";
import { useTabGoesOn } from "../data/use-goes-on";
import { connectionProblem, isTransportError, problemText } from "../transport/connection-errors";
import { findMatchingLoadoutSlot, useFastModeAndLoadouts } from "../data/use-composer-extras";
import { cacheEpoch, readSaved, writeSaved } from "../data/transcript-cache";
import { useApp } from "../state/AppProvider";
import { useHostFeatures } from "../state/host-features";
import { Button, Card } from "./primitives";
import { useTheme } from "./theme";

const CONTROL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "turn_started",
  "turn_completed",
  "settings_changed",
  "error",
  "recovery",
  "conversation",
]);

function controlEventSignature(events: readonly AgentEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (CONTROL_EVENT_TYPES.has(event.payload.type)) {
      return `${event.seq}:${event.id}:${event.payload.type}`;
    }
  }
  return "";
}

function sameTabControls(left: TabControls | null, right: TabControls | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.harness === right.harness
    && left.model === right.model
    && (left.effort ?? null) === (right.effort ?? null)
    && left.permissionMode === right.permissionMode
    && (left.requestedModel ?? null) === (right.requestedModel ?? null)
    && (left.requestedEffort ?? null) === (right.requestedEffort ?? null)
    && (left.requestedPermissionMode ?? null) === (right.requestedPermissionMode ?? null)
    && (left.fastMode ?? null) === (right.fastMode ?? null)
    && (left.requestedFastMode ?? null) === (right.requestedFastMode ?? null)
    && (left.fastModeNotice ?? null) === (right.fastModeNotice ?? null)
    && left.status === right.status
    && left.transport === right.transport;
}

function sameModels(left: readonly ModelInfo[], right: readonly ModelInfo[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

interface Choice { key: string; label: string; hint?: string; current?: boolean; pending?: boolean; onSelect(): void }

/**
 * The controls in pieces, for a composer that places them itself: `chips` in
 * its bar, `panel` (recovery, notes, sheets) above it, and Interrupt on its
 * send button while the agent works.
 */
export interface FastModeSetting {
  enabled: boolean;
  pending: boolean;
  disabled: boolean;
  notice?: string | null;
  toggle(): void;
}

export interface SessionControlParts {
  chips: ReactNode;
  /** The pickers one by one, for a composer that draws them its own way: what each shows, and how it opens. */
  /** `bypass`: whether the mode in force lets the agent act without asking. */
  settings: { model: Setting; effort: Setting | null; mode: Setting & { bypass: boolean }; fastMode?: FastModeSetting | null };
  panel: ReactNode;
  busy: boolean;
  working: boolean;
  interrupt(): void;
  stop(): void;
}
export interface Setting { label: string; disabled: boolean; open(): void }

/**
 * Stop, Interrupt, the recovery banner's actions, the model, effort and mode
 * pickers, and Continue in new session: what the desktop offers for a tab,
 * for a Mac that takes them (`sessionControls`).
 */
export function SessionControls({ sessionId, tabId, events, asks, connected, deviceScope, onOpenTab, children }: {
  sessionId: string;
  tabId: string;
  events: AgentEvent[];
  /** Requests waiting for an answer; their cards are drawn by the transcript. */
  asks: number;
  connected: boolean;
  /** Optional paired device scope (`driver` / `viewer`); omitted preserves legacy callers. */
  deviceScope?: DeviceScope | null;
  onOpenTab(tabId: string): void;
  /** Given, it lays the controls out; `null` when the Mac offers none. Without it they are drawn stacked. */
  children?: (parts: SessionControlParts | null) => ReactNode;
}) {
  const app = useApp();
  const { palette } = useTheme();
  const host = app.activeHost?.id;
  // Named by the Mac only while its runtime serves them (#730).
  const hostFeatures = useHostFeatures(app.api, host);
  const supported = hostFeatures?.sessionControls === 1;
  const composerExtras = hostFeatures?.composerExtras === 1 && typeof app.api?.hasComposerExtras === "function";
  const effectiveScope: DeviceScope | null | undefined = deviceScope !== undefined ? deviceScope : undefined;
  const extras = useFastModeAndLoadouts(composerExtras ? app.api : null, {
    deviceScope: effectiveScope,
    autoLoad: composerExtras && connected,
  });
  const goesOn = useTabGoesOn(app.sessions, sessionId, tabId);
  const [tab, setTab] = useState<TabControls | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  // Until the Mac answers, the tab's model and mode as they were last time: the row stays in place,
  // dimmed, instead of appearing once the phone connects (#983).
  const tabKey = `tab:${JSON.stringify([sessionId, tabId])}`;
  useEffect(() => {
    if (!host) return;
    let active = true;
    void readSaved(host, tabKey, isTabControls).then((saved) => { if (active && saved) setTab((current) => current ?? saved); });
    void readSaved(host, "models", isModelList).then((saved) => { if (active && saved) setModels((current) => current.length ? current : saved); });
    return () => { active = false; };
  }, [host, tabKey]);
  const [working, setWorking] = useState(false);
  // One action at a time, also between a tap and the render that disables the buttons: a resume is never sent twice.
  const [gate] = useState(oneAtATime);
  /** `tone`: an error, news, or a resume that may still be under way on the Mac. `reconnect`: offer to connect again. `connection`: suppressed while actively connecting/reconnecting. */
  const [feedback, setFeedback] = useState<{ tone: "error" | "success" | "pending"; text: string; reconnect?: boolean; connection?: boolean } | null>(null);
  const [pickerKind, setPickerKind] = useState<"model" | "retry-model" | "effort" | "mode" | null>(null);
  const [continuing, setContinuing] = useState(false);

  const refreshInFlight = useRef<Promise<void> | null>(null);
  const refreshQueued = useRef(false);
  const refreshScope = useRef(`${host ?? ""}:${sessionId}:${tabId}`);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    refreshScope.current = `${host ?? ""}:${sessionId}:${tabId}`;
    refreshInFlight.current = null;
    refreshQueued.current = false;
  }, [host, sessionId, tabId]);

  const refresh = useCallback(() => {
    const scope = `${host ?? ""}:${sessionId}:${tabId}`;
    if (refreshInFlight.current && refreshScope.current === scope) {
      refreshQueued.current = true;
      return refreshInFlight.current;
    }
    const run = (async () => {
      do {
        refreshQueued.current = false;
        // Taken before the request: a Mac forgotten while it is under way is not saved again.
        const epoch = host ? cacheEpoch(host) : 0;
        try {
          const next = await app.api.tabControls(sessionId, tabId);
          if (!mounted.current || refreshScope.current !== scope) return;
          setTab((current) => {
            if (sameTabControls(current, next)) return current;
            if (next && host) void writeSaved(host, tabKey, next, epoch);
            return next;
          });
        } catch {
          // The connection failed: what is shown stays, dimmed, until it is back.
        }
      } while (refreshQueued.current && mounted.current && refreshScope.current === scope);
    })().finally(() => {
      if (refreshInFlight.current === run) refreshInFlight.current = null;
    });
    refreshInFlight.current = run;
    return run;
  }, [app.api, host, sessionId, tabId, tabKey]);
  // Refresh only on control-affecting events, not every streamed delta/chunk.
  const controlSignal = useMemo(() => controlEventSignature(events), [events]);
  useEffect(() => { if (supported && connected) void refresh(); }, [connected, controlSignal, refresh, supported]);
  useEffect(() => {
    if (!supported || !connected) return;
    let active = true;
    const epoch = host ? cacheEpoch(host) : 0;
    void app.api.models().then((list) => {
      if (!active || !list.length) return;
      setModels((current) => {
        if (sameModels(current, list)) return current;
        if (host) void writeSaved(host, "models", list, epoch);
        return list;
      });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [app.api, connected, host, supported]);

  useEffect(() => {
    if (connected) setFeedback((current) => (current?.connection ? null : current));
  }, [connected]);

  if (!supported || !tab) return children ? <>{children(null)}</> : null;
  const view = settingsView(tab, models);
  const { kind, offer } = recoveryState(events, asks, tab, goesOn);
  // What was saved may be out of date: the agent's state is not claimed, and nothing is asked of the Mac, until it answers.
  const busy = connected && tab.status === "in_progress";
  const locked = working || !connected;
  // A resume may be asked for while the phone reconnects: it waits for the connection (#1290).
  const reconnecting = app.connectionStage === "connecting" || app.connectionStage === "reconnecting";
  const resumeLocked = working || !(connected || reconnecting);

  /** One action at a time; its error, or its outcome when that is news, is said under the controls. */
  const act = async (action: () => Promise<string | null>, success?: string) => {
    if (!gate.enter()) return;
    setWorking(true);
    setFeedback(null);
    try {
      const error = await action();
      setFeedback(error ? { tone: "error", text: error } : success ? { tone: "success", text: success } : null);
    } catch (cause) {
      const problem = connectionProblem(cause);
      if (problem !== null || isTransportError(cause)) {
        const text = problem ? `Connection problem: ${problemText(problem)}.` : "Connection to your computer was interrupted.";
        setFeedback({ tone: "error", text, reconnect: true, connection: true });
      } else {
        setFeedback({ tone: "error", text: cause instanceof Error ? cause.message : String(cause) });
      }
    } finally {
      gate.leave();
      setWorking(false);
      void refresh();
    }
  };
  /** A resume: what failed is said with the next step, and written to the connection log with its step and code. */
  const resume = (action: () => Promise<ResumeResult & { tabId?: string }>, success: string | null, then?: (tabId: string) => Promise<void> | void) => {
    if (!gate.enter()) return;
    setWorking(true);
    setFeedback(null);
    void (async () => {
      try {
        const result = await action();
        if (!result.done) return report(result.failure);
        if (result.tabId && then) await then(result.tabId);
        setFeedback(result.note ? { tone: "error", text: result.note } : success ? { tone: "success", text: success } : null);
      } catch (cause) {
        // Nothing above throws; should anything, it is said and logged like any other failure.
        app.connection.note("error", "Session resume failed", cause instanceof Error ? cause.message : String(cause));
        setFeedback({ tone: "error", text: "Not resumed: something on this phone stopped the request. Try again." });
      } finally {
        gate.leave();
        setWorking(false);
        void refresh();
      }
    })();
  };
  const report = (failure: ResumeFailure) => {
    app.connection.note(failure.pending ? "warning" : "error", failure.pending ? "Session resume not confirmed" : "Session resume failed", resumeLogDetail(failure));
    setFeedback({ tone: failure.pending ? "pending" : "error", text: failure.text, reconnect: failure.next === "reconnect", connection: failure.next === "reconnect" });
  };
  const done = (result: { done: true } | { done: false; message: string }) => result.done ? null : result.message;
  // Models the Mac re-reads as a picker opens, as the desktop's does.
  const freshModels = () => { void app.api.models(true).then((list) => { if (list.length) setModels(list); }).catch(() => undefined); };
  const modelChoices = (select: (model: ModelInfo) => void): Choice[] => view.groups.flatMap((group) => group.models.map((model) => {
    const option = view.modelOption(model);
    return { key: model.id, label: option.label, hint: group.title ?? undefined, current: model.id === view.model?.id, pending: option.pending, onSelect: () => select(model) };
  }));
  const chooseMode = (mode: string) => {
    const apply = () => void act(async () => done(await app.api.setMode(sessionId, tabId, mode)));
    if (mode !== BYPASS_MODE) return apply();
    const { flag, effect } = bypassEffect(tab.harness);
    Alert.alert("Full access?", `${effect}\n\n${flag}`, [{ text: "Cancel", style: "cancel" }, { text: "Use full access", style: "destructive", onPress: apply }]);
  };

  const interrupt = () => void act(async () => done(await app.api.interrupt(sessionId, tabId)));
  const stop = () => void act(async () => done(await app.api.stop(sessionId, tabId)));

  const isClaudeTab = tab.harness.toLowerCase() === "claude";
  const canMutateExtras = composerExtras && (deviceScope !== undefined ? deviceScope === "driver" : extras.canDrive);
  const fastEnabled = (tab.requestedFastMode ?? tab.fastMode) === true;
  const fastPending = tab.requestedFastMode !== undefined && tab.requestedFastMode !== null && tab.requestedFastMode !== tab.fastMode;

  const toggleFastMode = () => {
    if (!canMutateExtras) return;
    void act(async () => {
      const res = await extras.setFastMode(sessionId, tabId, !fastEnabled);
      return res.done ? null : res.message;
    });
  };

  const applyLoadoutSlot = (slot: ModelLoadoutSlot) => {
    if (!canMutateExtras) return;
    setPickerKind(null);
    void act(async () => {
      const res = await extras.applyLoadout(sessionId, tabId, slot, { currentHarness: tab.harness });
      return res.done ? null : res.message;
    }, `Switched to loadout #${slot.slot}`);
  };

  const activeLoadout = composerExtras
    ? findMatchingLoadoutSlot(extras.slots, {
      agent: tab.harness,
      model: tab.requestedModel ?? tab.model,
      effort: tab.requestedEffort ?? tab.effort ?? null,
      fast: fastEnabled,
    })
    : null;

  const fastModeSetting: FastModeSetting | null = composerExtras && isClaudeTab
    ? {
      enabled: fastEnabled,
      pending: fastPending,
      disabled: locked || !canMutateExtras || extras.busy,
      notice: tab.fastModeNotice,
      toggle: toggleFastMode,
    }
    : null;

  const buildModelSheetHeader = (): ReactNode => {
    if (!composerExtras) return null;
    const hasLoadouts = extras.filledSlots.length > 0;
    if (!isClaudeTab && !hasLoadouts) return null;
    return (
      <View style={styles.extrasSection}>
        {isClaudeTab ? (
          <View style={[styles.fastRow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <View style={styles.fastLabelGroup}>
              <Zap size={16} color={fastEnabled ? palette.accent : palette.muted} />
              <View style={styles.flex}>
                <Text style={[styles.fastTitle, { color: palette.ink }]}>Fast mode</Text>
                <Text style={[styles.message, { color: palette.muted }]}>
                  {tab.fastModeNotice ?? (fastPending ? "Switching after current turn…" : fastEnabled ? "Fast responses enabled" : "Standard response speed")}
                </Text>
              </View>
            </View>
            <Pressable hitSlop={6}
              accessibilityRole="switch"
              accessibilityLabel="Fast mode"
              accessibilityState={{ checked: fastEnabled, disabled: locked || !canMutateExtras || extras.busy }}
              disabled={locked || !canMutateExtras || extras.busy}
              onPress={() => { setPickerKind(null); toggleFastMode(); }}
              style={[
                styles.fastToggle,
                {
                  backgroundColor: fastEnabled ? palette.accent : palette.selected,
                  borderColor: fastEnabled ? palette.accent : palette.border,
                  opacity: (locked || !canMutateExtras || extras.busy) ? 0.45 : 1,
                },
              ]}
            >
              <Text style={[styles.fastToggleText, { color: fastEnabled ? palette.accentInk : palette.ink }]}>
                {fastEnabled ? "On" : "Off"}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {hasLoadouts ? (
          <View style={styles.loadoutsWrap}>
            <View style={styles.loadoutsHeader}>
              <View style={styles.loadoutsTitleRow}>
                <Star size={13} color={palette.accent} />
                <Text style={[styles.loadoutsTitle, { color: palette.muted }]}>Favourite loadouts</Text>
              </View>
              <Text style={[styles.message, { color: palette.faint }]}>{extras.filledSlots.length} pinned</Text>
            </View>
            <View style={styles.loadoutGrid}>
              {extras.slots.map((slot, idx) => {
                if (!slot) return null;
                const sameHarness = slot.agent.toLowerCase() === tab.harness.toLowerCase();
                const isActive = activeLoadout?.slot === slot.slot;
                const slotDisabled = locked || !canMutateExtras || !sameHarness || extras.busy;
                return (
                  <Pressable
                    key={`loadout-${idx + 1}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Loadout ${slot.slot}: ${slot.model}${slot.effort ? ` ${slot.effort}` : ""}${slot.fast ? " fast" : ""}`}
                    accessibilityState={{ selected: isActive, disabled: slotDisabled }}
                    disabled={slotDisabled}
                    onPress={() => applyLoadoutSlot(slot)}
                    style={[
                      styles.loadoutChip,
                      {
                        backgroundColor: isActive ? palette.selected : palette.raised,
                        borderColor: isActive ? palette.accent : palette.border,
                        opacity: slotDisabled ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.loadoutSlotNum, { color: isActive ? palette.accent : palette.faint }]}>#{slot.slot}</Text>
                    <View style={styles.flex}>
                      <Text numberOfLines={1} style={[styles.loadoutModel, { color: palette.ink }]}>{slot.model}</Text>
                      <Text numberOfLines={1} style={[styles.loadoutMeta, { color: palette.muted }]}>
                        {[slot.agent, slot.effort, slot.fast ? "Fast" : null].filter(Boolean).join(" · ")}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>
    );
  };

  const picker: { title: string; choices: Choice[]; header?: ReactNode } | null =
    pickerKind === "model"
      ? { title: "Model", header: buildModelSheetHeader(), choices: modelChoices((model) => void act(async () => done(await app.api.setModel(sessionId, tabId, model.id)))) }
      : pickerKind === "retry-model"
        ? { title: "Retry on another model", choices: modelChoices((model) => resume(() => retrySafely(app.api, sessionId, tabId, model.id), null)) }
        : pickerKind === "effort"
          ? { title: "Effort", choices: view.efforts.map((effort) => ({ key: effort.id, label: effort.label, current: effort.id === tab.effort, pending: effort.pending, onSelect: () => void act(async () => done(await app.api.setEffort(sessionId, tabId, effort.id))) })) }
          : pickerKind === "mode"
            ? { title: "Permission mode", choices: view.modes.map((mode) => ({ key: mode.id, label: mode.label, hint: mode.hint, current: mode.current, pending: mode.pending, onSelect: () => chooseMode(mode.id) })) }
            : null;

  const settings = {
    model: { label: view.modelName, disabled: locked, open: () => { freshModels(); if (composerExtras) void extras.refreshLoadouts(); setPickerKind("model"); } },
    effort: view.efforts.length ? { label: view.effortName ?? "Effort", disabled: locked, open: () => setPickerKind("effort") } : null,
    mode: { label: view.modeName, bypass: (tab.requestedPermissionMode ?? tab.permissionMode) === BYPASS_MODE, disabled: locked, open: () => setPickerKind("mode") },
    fastMode: fastModeSetting,
  };
  const chips = <>
    <Chip label={settings.model.label} disabled={locked} onPress={settings.model.open} />
    {settings.effort ? <Chip label={settings.effort.label} disabled={locked} onPress={settings.effort.open} /> : null}
    {fastModeSetting ? (
      <Chip
        label={fastModeSetting.enabled ? "Fast: on" : "Fast"}
        disabled={fastModeSetting.disabled}
        onPress={fastModeSetting.toggle}
      />
    ) : null}
    <Chip label={settings.mode.label} disabled={locked} onPress={settings.mode.open} />
  </>;
  const panel = <>
    {view.note ? (
      <View style={[styles.feedbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
        <Text accessibilityLiveRegion="polite" style={[styles.note, { color: palette.muted }]}>{view.note}</Text>
      </View>
    ) : null}
    {kind ? <Card style={[styles.recovery, { borderColor: palette.warning }]}>
      <Text style={[styles.title, { color: palette.ink }]}>{offer.title}</Text>
      <Text style={[styles.message, { color: palette.muted }]}>{offer.message}</Text>
      <View style={styles.actions}>
        {offer.resend ? <Button label="Resend last prompt" disabled={resumeLocked} onPress={() => resume(() => resendLast(app.api, sessionId, tabId), null)} /> : null}
        {offer.retry ? <Button label={offer.retry} kind={kind === "signed_out" ? "secondary" : "primary"} disabled={resumeLocked} onPress={() => resume(() => retrySafely(app.api, sessionId, tabId), null)} /> : null}
        {offer.sendContinue ? <Button label="Continue here" kind="secondary" disabled={resumeLocked} onPress={() => resume(() => continueHere(app.api, tabId), null)} /> : null}
        {offer.chooseModel ? <Button label="Choose another model" kind="secondary" disabled={resumeLocked} onPress={() => { freshModels(); setPickerKind("retry-model"); }} /> : null}
        <Button label="Stop session" kind="secondary" disabled={locked} onPress={stop} />
        {offer.continueInNewSession ? <Button label="Continue in new session" kind="secondary" disabled={resumeLocked} onPress={() => setContinuing(true)} /> : null}
      </View>
    </Card> : null}
    {feedback && !(feedback.connection && !connected && reconnecting) ? <View style={[styles.feedbackCard, styles.feedback, { backgroundColor: palette.card, borderColor: feedback.tone === "error" ? palette.danger : palette.border }]}>
      <Text accessibilityLiveRegion="polite" style={[styles.note, styles.flex, { color: feedback.tone === "error" ? palette.danger : feedback.tone === "pending" ? palette.muted : palette.success }]}>{feedback.text}</Text>
      {feedback.reconnect && !connected ? <Button label="Reconnect" kind="secondary" size="small" onPress={() => app.retryConnection()} /> : null}
    </View> : null}
    <ChoiceSheet picker={picker} onClose={() => setPickerKind(null)} />
    {continuing ? <ContinueSheet tab={tab} models={models} onClose={() => setContinuing(false)} onStart={(settings, mode) => {
      setContinuing(false);
      resume(() => continueInNewTab(app.api, sessionId, tabId, settings, mode), "Continued in a new conversation.", async (next) => {
        await app.refreshSessions();
        onOpenTab(next);
      });
    }} /> : null}
  </>;

  if (children) return <>{children({ chips, settings, panel, busy, working, interrupt, stop })}</>;
  return <View style={styles.wrap}>
    {busy ? <View style={styles.row}>
      <Button label="Stop" kind="secondary" disabled={working} onPress={interrupt} style={styles.flex} />
      <Button label="Stop session" kind="danger" disabled={working} onPress={stop} style={styles.flex} />
    </View> : null}
    <View style={styles.row}>{chips}</View>
    {panel}
  </View>;
}

function isTabControls(value: unknown): value is TabControls {
  const tab = value as TabControls | null;
  return !!tab && typeof tab === "object" && typeof tab.harness === "string" && typeof tab.model === "string" && typeof tab.permissionMode === "string" && typeof tab.status === "string";
}

function isModelList(value: unknown): value is ModelInfo[] {
  return Array.isArray(value) && value.every((model) => typeof model?.id === "string" && typeof model.harness === "string");
}

function Chip({ label, disabled, onPress }: { label: string; disabled?: boolean; onPress(): void }) {
  const { palette } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} hitSlop={8} style={({ pressed }) => [styles.chip, { backgroundColor: pressed ? palette.selected : "transparent" }, disabled && styles.disabled]}>
    <Text numberOfLines={1} style={{ color: palette.muted, fontSize: 13, fontWeight: "500" }}>{label}</Text>
  </Pressable>;
}

function ChoiceSheet({ picker, onClose }: { picker: { title: string; choices: Choice[]; header?: ReactNode } | null; onClose(): void }) {
  const { palette } = useTheme();
  // The sheet’s foot clears the home indicator, and on Android the navigation bar drawn over the app.
  const insets = useSafeAreaInsets();
  return <Modal visible={!!picker} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
    <Pressable accessibilityLabel="Close" style={styles.backdrop} onPress={onClose} />
    <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
      <View style={[styles.grabber, { backgroundColor: palette.faint }]} />
      <Text accessibilityRole="header" style={[styles.sheetTitle, { color: palette.ink }]}>{picker?.title}</Text>
      <ScrollView style={styles.list}>
        {picker?.header}
        {picker?.choices.map((choice) => <Pressable key={choice.key} accessibilityRole="button" accessibilityLabel={choice.label} accessibilityState={{ selected: !!choice.current }} onPress={() => { onClose(); choice.onSelect(); }} style={({ pressed }) => [styles.choice, pressed && { backgroundColor: palette.selected }]}>
          <View style={styles.flex}>
            <Text style={[styles.choiceLabel, { color: palette.ink }]}>{choice.label}{choice.pending ? "  · switching…" : ""}</Text>
            {choice.hint ? <Text style={[styles.choiceHint, { color: palette.muted }]}>{choice.hint}</Text> : null}
          </View>
          {choice.current ? <Check size={18} color={palette.ink} strokeWidth={2.2} /> : null}
        </Pressable>)}
      </ScrollView>
    </View>
  </Modal>;
}

/** The agent, settings and context a new conversation in this session starts with. */
function ContinueSheet({ tab, models, onClose, onStart }: { tab: TabControls; models: ModelInfo[]; onClose(): void; onStart(settings: NewTabSettings, mode: ContextMode): void }) {
  const { palette } = useTheme();
  const harnesses = [...new Set([tab.harness, ...models.map((model) => model.harness)])];
  const [settings, setSettings] = useState<NewTabSettings>({ harness: tab.harness, model: tab.model, effort: tab.effort ?? null, permissionMode: tab.permissionMode });
  const [mode, setMode] = useState<ContextMode>("focused");
  const insets = useSafeAreaInsets();
  const own = models.filter((model) => model.harness === settings.harness);
  const model = modelForTab(own, settings.model);
  const efforts = effortChoices(model, settings.effort);
  const row = (label: string, options: { key: string; label: string; selected: boolean; onPress(): void }[]) => <View style={styles.field}>
    <Text style={[styles.message, { color: palette.muted }]}>{label}</Text>
    <View style={styles.actions}>{options.map((option) => <Pressable key={option.key} accessibilityRole="button" accessibilityState={{ selected: option.selected }} onPress={option.onPress} style={[styles.sheetChip, { backgroundColor: option.selected ? palette.accent : palette.raised }]}>
      <Text style={{ color: option.selected ? palette.accentInk : palette.ink, fontSize: 15 }}>{option.label}</Text>
    </Pressable>)}</View>
  </View>;
  return <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
    <Pressable accessibilityLabel="Close" style={styles.backdrop} onPress={onClose} />
    <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
      <View style={[styles.grabber, { backgroundColor: palette.faint }]} />
      <Text accessibilityRole="header" style={[styles.sheetTitle, { color: palette.ink }]}>Continue in new session</Text>
      <ScrollView style={styles.list}>
        {row("Agent", harnesses.map((harness) => ({ key: harness, label: harness, selected: harness === settings.harness, onPress: () => setSettings({ harness, model: harness === tab.harness ? tab.model : "", effort: null, permissionMode: settings.permissionMode }) })))}
        {own.length ? row("Model", own.map((choice) => ({ key: choice.id, label: choice.label, selected: choice.id === model?.id, onPress: () => setSettings({ ...settings, model: choice.id, effort: null }) }))) : null}
        {efforts.length ? row("Effort", efforts.map((effort) => ({ key: effort, label: EFFORT_LABEL[effort] ?? effort, selected: effort === settings.effort, onPress: () => setSettings({ ...settings, effort }) }))) : null}
        {row("Permission mode", PERMISSION_MODES.map((choice) => ({ key: choice.id, label: choice.label, selected: choice.id === settings.permissionMode, onPress: () => setSettings({ ...settings, permissionMode: choice.id }) })))}
        {row("Context", [{ key: "focused", label: "Focused", selected: mode === "focused", onPress: () => setMode("focused") }, { key: "full", label: "Complete history", selected: mode === "full", onPress: () => setMode("full") }])}
      </ScrollView>
      <Button label="Start" onPress={() => onStart(settings, mode)} />
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 12, paddingTop: 6, gap: 6 },
  row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  flex: { flex: 1 },
  feedback: { flexDirection: "row", alignItems: "center", gap: 8 },
  feedbackCard: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 8 },
  chip: { minHeight: 32, justifyContent: "center", borderRadius: 14, paddingHorizontal: 9, paddingVertical: 6, maxWidth: 180 },
  sheetChip: { minHeight: 44, justifyContent: "center", borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, maxWidth: 220 },
  disabled: { opacity: 0.4 },
  note: { ...typography.support },
  recovery: { padding: 16, gap: 6 },
  title: { ...typography.body, fontWeight: "600" },
  message: { ...typography.body },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  backdrop: { flex: 1, backgroundColor: "#00000080" },
  sheet: { paddingHorizontal: 16, paddingTop: 8, gap: 10, maxHeight: "76%", borderTopLeftRadius: 18, borderTopRightRadius: 18, borderTopWidth: StyleSheet.hairlineWidth, borderColor: "#80808040" },
  grabber: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, opacity: 0.6, marginBottom: 2 },
  sheetTitle: { fontSize: 17, lineHeight: 22, fontWeight: "600", paddingHorizontal: 8 },
  list: { flexGrow: 0 },
  choice: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 9, paddingHorizontal: 8, borderRadius: 12 },
  choiceLabel: { fontSize: 16, lineHeight: 21 },
  choiceHint: { ...typography.support, marginTop: 1 },
  field: { gap: 4, marginBottom: 8 },
  extrasSection: { gap: 10, marginBottom: 10 },
  fastRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 10 },
  fastLabelGroup: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  fastTitle: { ...typography.body, fontWeight: "600" },
  fastToggle: { minWidth: 50, minHeight: 32, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center", paddingHorizontal: 10 },
  fastToggleText: { ...typography.support, fontWeight: "600" },
  loadoutsWrap: { gap: 6 },
  loadoutsHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  loadoutsTitleRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  loadoutsTitle: { ...typography.support, fontWeight: "600" },
  loadoutGrid: { gap: 6 },
  loadoutChip: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 7 },
  loadoutSlotNum: { ...typography.support, fontWeight: "600", minWidth: 22 },
  loadoutModel: { ...typography.body, fontWeight: "600" },
  loadoutMeta: { ...typography.support },
});
