import { useMemo } from "react";
import { Linking, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  AudioLines,
  Bluetooth,
  Cpu,
  Hand,
  Headphones,
  LoaderCircle,
  Mic,
  MicOff,
  Radio,
  RotateCcw,
  Settings,
  Volume2,
  Waves,
  X,
} from "lucide-react-native";
import type { VoiceVadMode } from "@mobile/data/host-api";
import type { DuplexVoiceSnapshot } from "@mobile/voice/duplex-transport";
import type { MobileVoiceBackend, MobileVoicePhase } from "@mobile/voice/twoWayVoice";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

const WAVE_BAR_COUNT = 20;

export interface VoiceModeBarProps {
  /** Current duplex voice snapshot from `useDuplexVoiceTransport`. */
  snapshot: Pick<
    DuplexVoiceSnapshot,
    | "phase"
    | "active"
    | "starting"
    | "isMuted"
    | "isCapturePaused"
    | "echoCancellationActive"
    | "vadMode"
    | "backend"
    | "sampleRateHz"
    | "inputLevel"
    | "audioRoute"
    | "audioRouteNotice"
    | "interruptionReason"
    | "latestTranscript"
    | "lastError"
  >;
  /** Rolling normalized loudness levels `[0, 1]` for live waveform bars. */
  levels?: readonly number[];
  /** Optional active agent name (e.g., "Claude") for processing copy. */
  agentName?: string;
  /** Explicit microphone permission denied override (also inferred from `lastError`). */
  permissionDenied?: boolean;
  /** Render the bar even when `phase === "idle"` and inactive (e.g. idle state preview). */
  showWhenIdle?: boolean;
  /** Whether the Push-to-Talk control is currently held down. */
  pttPressed?: boolean;
  onStart?(): void;
  onStop(): void;
  onInterrupt(): void;
  onToggleMute(): void;
  onChangeVadMode(mode: VoiceVadMode): void;
  onPushToTalkPressIn?(): void;
  onPushToTalkPressOut?(): void;
  onResume?(): void;
  onOpenSettings?(): void;
  onDismissError?(): void;
}

/** Formats the active voice backend / AEC capability as a compact badge label. */
export function voiceBackendLabel(
  backend: MobileVoiceBackend,
  echoCancellationActive: boolean,
): string {
  switch (backend) {
    case "two-way-audio-apple-speech":
      return echoCancellationActive ? "Apple Speech · AEC" : "Apple Speech";
    case "two-way-audio-remote-stt":
      return echoCancellationActive ? "Duplex · AEC" : "Duplex Audio";
    case "os-speech-fallback":
      return "OS Speech";
    default:
      return "Voice Fallback";
  }
}

/** Detects whether a voice error string indicates denied microphone permissions. */
export function isMicPermissionError(message: string | null | undefined): boolean {
  if (!message) return false;
  return /permission|microphone.*denied|denied.*microphone|allow.*microphone/i.test(message);
}

/** Builds a bounded array of waveform heights from rolling levels or a scalar input level. */
function resolveWaveLevels(levels: readonly number[] | undefined, inputLevel: number): number[] {
  if (levels && levels.length > 0) {
    return levels.slice(-WAVE_BAR_COUNT).map((v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0)));
  }
  const clamped = Math.max(0, Math.min(1, Number.isFinite(inputLevel) ? inputLevel : 0));
  return Array.from({ length: WAVE_BAR_COUNT }, (_, index) => {
    const wave = Math.abs(Math.sin((index + 1) * 0.7)) * 0.65 + 0.35;
    return clamped > 0 ? Math.min(1, clamped * wave) : 0.08 * wave;
  });
}

function phaseLabel(phase: MobileVoicePhase, starting: boolean): string {
  if (starting) return "Connecting…";
  switch (phase) {
    case "listening":
      return "Listening";
    case "processing":
      return "Processing";
    case "speaking":
      return "Speaking";
    case "interrupted":
      return "Interrupted";
    default:
      return "Idle";
  }
}

function phaseDescription(
  phase: MobileVoicePhase,
  starting: boolean,
  vadMode: VoiceVadMode,
  agentName: string,
  latestTranscript: string | null,
  isMuted: boolean,
): { title: string; subtitle: string } {
  if (starting) {
    return {
      title: "Starting full-duplex voice…",
      subtitle: "Initializing microphone and host audio stream",
    };
  }
  const modeCopy = vadMode === "push_to_talk" ? "Push-to-Talk" : "Hands-Free VAD";
  switch (phase) {
    case "listening":
      if (isMuted && vadMode === "push_to_talk") {
        return {
          title: latestTranscript ? `“${latestTranscript}”` : "Hold to talk when ready",
          subtitle: "Push-to-Talk · Release to send",
        };
      }
      if (isMuted) {
        return {
          title: "Microphone muted",
          subtitle: "Tap Unmute to resume listening",
        };
      }
      return {
        title: latestTranscript ? `“${latestTranscript}”` : "Listening… speak naturally",
        subtitle: `${modeCopy} · Live audio capture`,
      };
    case "processing":
      return {
        title: `Sending transcript to ${agentName}…`,
        subtitle: latestTranscript ? `“${latestTranscript}”` : "Waiting for assistant reply",
      };
    case "speaking":
      return {
        title: "Speak anytime to interrupt",
        subtitle: `${modeCopy} · Barge-in armed`,
      };
    case "interrupted":
      return {
        title: "Barge-in cancelled speech",
        subtitle: "Listening next",
      };
    default:
      return {
        title: "Tap Start to begin duplex voice",
        subtitle: `${modeCopy} · Echo-cancelled barge-in`,
      };
  }
}

/**
 * Full-Duplex Two-Way Voice Mode dock bar (PRO-642 · Superdesign 42.01a & 42.01b).
 *
 * Displays all five duplex phases (`idle`, `listening`, `processing`, `speaking`,
 * `interrupted`), live waveform, Hands-Free VAD vs Push-to-Talk toggle, barge-in
 * `Interrupt` CTA, mic-denied & Bluetooth/interruption recovery banners, and Stop.
 */
export function VoiceModeBar({
  snapshot,
  levels,
  agentName = "Agent",
  permissionDenied,
  showWhenIdle = false,
  pttPressed = false,
  onStart,
  onStop,
  onInterrupt,
  onToggleMute,
  onChangeVadMode,
  onPushToTalkPressIn,
  onPushToTalkPressOut,
  onResume,
  onOpenSettings,
  onDismissError,
}: VoiceModeBarProps) {
  const { palette } = useTheme();
  const micDenied = Boolean(permissionDenied || isMicPermissionError(snapshot.lastError));
  const hasRouteBanner = Boolean(
    snapshot.audioRouteNotice ||
      snapshot.interruptionReason ||
      snapshot.audioRoute === "bluetooth" ||
      snapshot.audioRoute === "wired",
  );
  const hasGenericError = Boolean(snapshot.lastError && !micDenied);
  const isVisible = snapshot.active || snapshot.starting || showWhenIdle || micDenied || hasGenericError || Boolean(snapshot.interruptionReason);

  const waveBars = useMemo(
    () => resolveWaveLevels(levels, snapshot.inputLevel),
    [levels, snapshot.inputLevel],
  );

  if (!isVisible) return null;

  const accentTone = (() => {
    switch (snapshot.phase) {
      case "listening":
        return palette.accent;
      case "processing":
        return palette.warning;
      case "speaking":
        return palette.success;
      case "interrupted":
        return palette.danger;
      default:
        return palette.muted;
    }
  })();

  const phaseSoftBg = paletteTint(accentTone, "24") ?? palette.raised;
  const phaseBorder = paletteTint(accentTone, "57") ?? palette.border;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "5c") ?? palette.border;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const infoBorder = paletteTint(palette.info, "57") ?? palette.border;
  const rateKhz = snapshot.sampleRateHz ? `${Math.round(snapshot.sampleRateHz / 1000)} kHz` : "16 kHz";
  const badgeText = phaseLabel(snapshot.phase, snapshot.starting);
  const copy = phaseDescription(
    snapshot.phase,
    snapshot.starting,
    snapshot.vadMode,
    agentName,
    snapshot.latestTranscript,
    snapshot.isMuted,
  );
  const showMainCard = snapshot.active || snapshot.starting || showWhenIdle;
  const isPtt = snapshot.vadMode === "push_to_talk";
  const settingsTitle = Platform.OS === "ios" ? "Open iOS Settings" : "Open Settings";

  const handleOpenSettings = () => {
    if (onOpenSettings) {
      onOpenSettings();
      return;
    }
    if (typeof Linking?.openSettings === "function") {
      void Linking.openSettings();
    }
  };

  const renderPhaseIcon = () => {
    switch (snapshot.phase) {
      case "listening":
        return <AudioLines size={13} color={accentTone} />;
      case "processing":
        return <LoaderCircle size={13} color={accentTone} />;
      case "speaking":
        return <Volume2 size={13} color={accentTone} />;
      case "interrupted":
        return <Hand size={13} color={accentTone} />;
      default:
        return <Radio size={13} color={accentTone} />;
    }
  };

  const routeTitle = snapshot.interruptionReason === "blocked"
    ? "Audio session interrupted"
    : snapshot.interruptionReason === "capture_paused"
      ? "Microphone capture paused"
      : snapshot.audioRoute === "bluetooth"
        ? "Bluetooth audio active"
        : snapshot.audioRoute === "wired"
          ? "Wired headset active"
          : "Audio route updated";

  const routeDetail = snapshot.audioRouteNotice ??
    (snapshot.audioRoute === "bluetooth"
      ? snapshot.echoCancellationActive
        ? "Bluetooth headset · Hardware AEC active"
        : "Audio routed to Bluetooth headset"
      : "Audio route changed");

  return (
    <View testID="voice-mode-container" style={styles.stack}>
      {/* Microphone Permission Denied Recovery Banner (42.01b) */}
      {micDenied ? (
        <View
          testID="voice-mic-denied-banner"
          accessibilityRole="alert"
          style={[styles.recoveryBanner, { backgroundColor: dangerSoft, borderColor: dangerBorder }]}
        >
          <View style={styles.bannerTopRow}>
            <MicOff size={17} color={palette.danger} />
            <View style={styles.flex}>
              <Text style={[styles.bannerTitle, { color: palette.danger }]}>Microphone access denied</Text>
              <Text style={[styles.bannerBody, { color: palette.ink }]}>
                {snapshot.lastError || "Enable Microphone in Settings to use Full-Duplex Voice Mode or dictation."}
              </Text>
            </View>
            {onDismissError ? (
              <Pressable
                testID="voice-error-dismiss"
                accessibilityRole="button"
                accessibilityLabel="Dismiss voice error"
                hitSlop={8}
                onPress={onDismissError}
                style={styles.dismissBtn}
              >
                <X size={15} color={palette.muted} />
              </Pressable>
            ) : null}
          </View>
          <View style={styles.bannerActions}>
            <Pressable
              testID="voice-open-settings"
              accessibilityRole="button"
              accessibilityLabel={settingsTitle}
              onPress={handleOpenSettings}
              style={[styles.bannerActionBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <Settings size={13} color={palette.ink} />
              <Text style={[styles.bannerActionText, { color: palette.ink }]}>{settingsTitle}</Text>
            </Pressable>
            {onStart ? (
              <Pressable
                testID="voice-retry-start"
                accessibilityRole="button"
                accessibilityLabel="Try again"
                onPress={onStart}
                style={[styles.bannerActionBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <RotateCcw size={13} color={palette.ink} />
                <Text style={[styles.bannerActionText, { color: palette.ink }]}>Try again</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Bluetooth / Audio-Route / Interruption Recovery Banner (42.01a & 42.01b) */}
      {hasRouteBanner ? (
        <View
          testID="voice-audio-route-banner"
          accessibilityRole="summary"
          style={[styles.routeBanner, { backgroundColor: infoSoft, borderColor: infoBorder }]}
        >
          {snapshot.audioRoute === "bluetooth" ? (
            <Bluetooth size={16} color={palette.info} />
          ) : (
            <Headphones size={16} color={palette.info} />
          )}
          <View style={styles.flex}>
            <Text style={[styles.routeTitle, { color: palette.ink }]}>{routeTitle}</Text>
            <Text numberOfLines={2} style={[styles.routeDetail, { color: palette.muted }]}>{routeDetail}</Text>
          </View>
          {(snapshot.interruptionReason === "capture_paused" || snapshot.interruptionReason === "blocked") && (onResume || onStart) ? (
            <Pressable
              testID="voice-route-resume"
              accessibilityRole="button"
              accessibilityLabel="Resume voice mode"
              onPress={onResume ?? onStart}
              style={[styles.resumeBtn, { backgroundColor: palette.card, borderColor: infoBorder }]}
            >
              <Text style={[styles.resumeBtnText, { color: palette.info }]}>Resume</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Generic Voice Error Banner */}
      {hasGenericError ? (
        <View
          testID="voice-generic-error-banner"
          accessibilityRole="alert"
          style={[styles.routeBanner, { backgroundColor: dangerSoft, borderColor: dangerBorder }]}
        >
          <MicOff size={16} color={palette.danger} />
          <Text style={[styles.flex, styles.bannerBody, { color: palette.ink }]}>{snapshot.lastError}</Text>
          {onStart ? (
            <Pressable
              testID="voice-error-retry"
              accessibilityRole="button"
              accessibilityLabel="Retry voice mode"
              onPress={onStart}
              style={[styles.resumeBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <Text style={[styles.resumeBtnText, { color: palette.ink }]}>Retry</Text>
            </Pressable>
          ) : null}
          {onDismissError ? (
            <Pressable
              testID="voice-error-dismiss"
              accessibilityRole="button"
              accessibilityLabel="Dismiss voice error"
              hitSlop={8}
              onPress={onDismissError}
              style={styles.dismissBtn}
            >
              <X size={15} color={palette.muted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Active Full-Duplex Voice Mode Card */}
      {showMainCard ? (
        <View
          testID="voice-mode-bar"
          accessibilityLabel="Full-duplex voice mode"
          style={[
            styles.card,
            {
              backgroundColor: palette.card,
              borderColor: snapshot.active ? phaseBorder : palette.border,
            },
          ]}
        >
          {/* Top Row: Phase Badge, Backend/AEC Pill, Stop/Start CTA */}
          <View style={styles.topRow}>
            <View style={styles.badgeGroup}>
              <View
                testID="voice-mode-phase-badge"
                style={[styles.phaseBadge, { backgroundColor: phaseSoftBg, borderColor: phaseBorder }]}
              >
                {renderPhaseIcon()}
                <Text style={[styles.phaseBadgeText, { color: accentTone }]}>{badgeText}</Text>
              </View>
              <View style={[styles.metaPill, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <Cpu size={11} color={palette.muted} />
                <Text style={[styles.metaPillText, { color: palette.muted }]}>
                  {`${voiceBackendLabel(snapshot.backend, snapshot.echoCancellationActive)} · ${rateKhz}`}
                </Text>
              </View>
            </View>

            {snapshot.active || snapshot.starting ? (
              <Pressable
                testID="voice-mode-stop"
                accessibilityRole="button"
                accessibilityLabel="Stop voice mode"
                onPress={onStop}
                style={[styles.endPill, { backgroundColor: dangerSoft, borderColor: dangerBorder }]}
              >
                <Radio size={12} color={palette.danger} />
                <Text style={[styles.endPillText, { color: palette.danger }]}>End Voice</Text>
              </Pressable>
            ) : onStart ? (
              <Pressable
                testID="voice-mode-start"
                accessibilityRole="button"
                accessibilityLabel="Start voice mode"
                onPress={onStart}
                style={[styles.startPill, { backgroundColor: palette.accent }]}
              >
                <Text style={[styles.startPillText, { color: palette.accentInk }]}>Start</Text>
              </Pressable>
            ) : null}
          </View>

          {/* Status Copy + Live Waveform */}
          <View style={[styles.statusStrip, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <View style={styles.flex}>
              <Text numberOfLines={2} style={[styles.statusTitle, { color: palette.ink }]}>
                {copy.title}
              </Text>
              <Text numberOfLines={1} style={[styles.statusSubtitle, { color: palette.muted }]}>
                {copy.subtitle}
              </Text>
            </View>
            {snapshot.phase === "listening" || snapshot.phase === "speaking" ? (
              <View
                testID="voice-mode-waveform"
                accessibilityLabel="Live voice waveform"
                style={styles.waveBox}
              >
                {waveBars.map((level, index) => (
                  <View
                    key={index}
                    style={[
                      styles.waveBar,
                      {
                        height: Math.max(4, Math.round(4 + level * 20)),
                        backgroundColor: snapshot.isMuted ? palette.faint : accentTone,
                        opacity: 0.3 + 0.7 * Math.min(1, index / Math.max(1, waveBars.length * 0.4)),
                      },
                    ]}
                  />
                ))}
              </View>
            ) : null}
          </View>

          {/* Push-to-Talk Hold Surface (42.01b) */}
          {snapshot.active && isPtt ? (
            <Pressable
              testID="voice-mode-ptt-button"
              accessibilityRole="button"
              accessibilityLabel={pttPressed ? "Release to send speech" : "Hold to talk"}
              accessibilityState={{ selected: pttPressed }}
              onPressIn={onPushToTalkPressIn}
              onPressOut={onPushToTalkPressOut}
              onPress={!onPushToTalkPressIn ? onToggleMute : undefined}
              style={[
                styles.pttButton,
                {
                  backgroundColor: pttPressed ? palette.success : palette.accent,
                },
              ]}
            >
              <Mic size={17} color={palette.accentInk} />
              <Text style={[styles.pttButtonText, { color: palette.accentInk }]}>
                {pttPressed ? "Listening… Release to Send" : "Hold to Talk · Release to Send"}
              </Text>
            </Pressable>
          ) : null}

          {/* Bottom Controls: Hands-Free / Push-to-Talk Toggle, Mute, Barge-In Interrupt */}
          {snapshot.active ? (
            <View style={styles.controlsRow}>
              <Pressable
                testID="voice-mode-vad-toggle"
                accessibilityRole="button"
                accessibilityLabel={isPtt ? "Switch to Hands-Free VAD" : "Switch to Push-to-Talk"}
                accessibilityState={{ selected: isPtt }}
                onPress={() => onChangeVadMode(isPtt ? "hands_free" : "push_to_talk")}
                style={[styles.controlBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <Waves size={14} color={palette.accent} />
                <Text style={[styles.controlBtnText, { color: palette.ink }]}>
                  {isPtt ? "Push-to-Talk" : "Hands-Free"}
                </Text>
              </Pressable>

              <Pressable
                testID="voice-mode-mute"
                accessibilityRole="button"
                accessibilityLabel={snapshot.isMuted ? "Unmute microphone" : "Mute microphone"}
                accessibilityState={{ selected: snapshot.isMuted }}
                onPress={onToggleMute}
                style={[
                  styles.controlBtn,
                  {
                    backgroundColor: snapshot.isMuted ? dangerSoft : palette.raised,
                    borderColor: snapshot.isMuted ? dangerBorder : palette.border,
                  },
                ]}
              >
                {snapshot.isMuted ? (
                  <MicOff size={14} color={palette.danger} />
                ) : (
                  <Mic size={14} color={palette.ink} />
                )}
                <Text style={[styles.controlBtnText, { color: snapshot.isMuted ? palette.danger : palette.ink }]}>
                  {snapshot.isMuted ? "Muted" : "Mute"}
                </Text>
              </Pressable>

              <Pressable
                testID="voice-mode-interrupt"
                accessibilityRole="button"
                accessibilityLabel={snapshot.phase === "processing" ? "Cancel voice turn" : "Interrupt"}
                onPress={onInterrupt}
                style={[
                  styles.interruptBtn,
                  {
                    backgroundColor: snapshot.phase === "speaking" || snapshot.phase === "interrupted" ? dangerSoft : palette.raised,
                    borderColor: snapshot.phase === "speaking" || snapshot.phase === "interrupted" ? dangerBorder : palette.border,
                  },
                ]}
              >
                <Hand
                  size={14}
                  color={snapshot.phase === "speaking" || snapshot.phase === "interrupted" ? palette.danger : palette.muted}
                />
                <Text
                  style={[
                    styles.interruptBtnText,
                    {
                      color: snapshot.phase === "speaking" || snapshot.phase === "interrupted" ? palette.danger : palette.ink,
                    },
                  ]}
                >
                  {snapshot.phase === "processing" ? "Cancel" : "Interrupt"}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 8 },
  flex: { flex: 1, minWidth: 0 },
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  badgeGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
  },
  phaseBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  phaseBadgeText: { fontSize: 12, fontWeight: "700" },
  metaPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  metaPillText: { fontSize: 11.5, fontWeight: "500" },
  endPill: {
    minHeight: 32,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  endPillText: { fontSize: 12, fontWeight: "700" },
  startPill: {
    minHeight: 32,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 9,
    justifyContent: "center",
  },
  startPillText: { fontSize: 12, fontWeight: "700" },
  statusStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusTitle: { fontSize: 13, fontWeight: "600", lineHeight: 18 },
  statusSubtitle: { fontSize: 11.5, lineHeight: 16, marginTop: 1 },
  waveBox: {
    width: 108,
    height: 26,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 2.5,
    overflow: "hidden",
  },
  waveBar: { width: 3, borderRadius: 1.5 },
  pttButton: {
    minHeight: 46,
    borderRadius: 13,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  pttButtonText: { fontSize: 14.5, fontWeight: "700" },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  controlBtn: {
    minHeight: 38,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  controlBtnText: { fontSize: 12.5, fontWeight: "600" },
  interruptBtn: {
    flex: 1,
    minWidth: 96,
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  interruptBtnText: { fontSize: 13, fontWeight: "700" },
  recoveryBanner: {
    borderRadius: 15,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  bannerTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  bannerTitle: { fontSize: 13.5, fontWeight: "700", lineHeight: 18 },
  bannerBody: { fontSize: 12.5, lineHeight: 17, marginTop: 2 },
  bannerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  bannerActionBtn: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  bannerActionText: { fontSize: 12.5, fontWeight: "600" },
  routeBanner: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
  },
  routeTitle: { fontSize: 13, fontWeight: "600", lineHeight: 17 },
  routeDetail: { fontSize: 12, lineHeight: 16, marginTop: 1 },
  resumeBtn: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  resumeBtnText: { fontSize: 12.5, fontWeight: "700" },
  dismissBtn: { padding: 4 },
});
