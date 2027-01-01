import { typography } from "@mobile/ui/typography";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AlertCircle, LoaderCircle, Pause, Play, Square, Volume2 } from "lucide-react-native";
import type { ReadAloudSnapshot, ReadAloudSource } from "@mobile/voice/read-aloud";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

const PLAYBACK_RATES = [0.75, 1.0, 1.25, 1.5] as const;

export interface ReadingAloudBarProps {
  /** Current Read Aloud TTS state snapshot from `useReadAloud`. */
  snapshot: Pick<
    ReadAloudSnapshot,
    | "state"
    | "messageId"
    | "source"
    | "engine"
    | "rate"
    | "elapsedMs"
    | "estimatedDurationMs"
    | "progress"
    | "error"
  >;
  /** Optional speaker display label (e.g. "Claude", "Codex", "Assistant"). */
  speakerLabel?: string;
  onTogglePause(): void;
  onStop(): void;
  onChangeRate?(rate: number): void;
}

/** Formats milliseconds into `m:ss` (e.g. `24000` -> `"0:24"`, `72000` -> `"1:12"`). */
export function formatReadAloudTime(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
}

function sourceSubtitle(source: ReadAloudSource, engine: string | null, speakerLabel?: string): string {
  const sourceLabel =
    source === "host_audio"
      ? "Host TTS stream"
      : source === "host_chunks_device_tts"
        ? "Host chunks · On-device speech"
        : "On-device speech";
  const parts = [speakerLabel?.trim() || null, sourceLabel, engine && engine !== "device_tts" ? engine : null].filter(Boolean);
  return parts.join(" · ");
}

function nextPlaybackRate(current: number): number {
  const idx = PLAYBACK_RATES.findIndex((rate) => Math.abs(rate - current) < 0.05);
  return PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1.0;
}

/**
 * Compact per-message Read Aloud (TTS) playback bar (PRO-642 · Superdesign 42.02a).
 *
 * Shows speaker label, elapsed / estimated duration scrubber, speed control,
 * Pause/Resume toggle, and Stop button above the composer.
 */
export function ReadingAloudBar({
  snapshot,
  speakerLabel,
  onTogglePause,
  onStop,
  onChangeRate,
}: ReadingAloudBarProps) {
  const { palette } = useTheme();
  if (snapshot.state === "idle") return null;

  const isError = snapshot.state === "error";
  const isLoading = snapshot.state === "loading";
  const isPaused = snapshot.state === "paused";

  const tone = isError ? palette.danger : palette.info;
  const toneSoft = "transparent";
  const toneBorder = paletteTint(tone, "57") ?? palette.border;

  const elapsedLabel = formatReadAloudTime(snapshot.elapsedMs);
  const totalLabel = formatReadAloudTime(snapshot.estimatedDurationMs);
  const clampedProgress = Math.max(0, Math.min(1, Number.isFinite(snapshot.progress) ? snapshot.progress : 0));
  const progressPct = Math.round(clampedProgress * 100);
  const rateLabel = `${snapshot.rate.toFixed(snapshot.rate % 1 === 0 ? 1 : 2).replace(/0$/, "")}×`;

  const headline = isError
    ? "Read aloud unavailable"
    : isLoading
      ? "Preparing speech…"
      : isPaused
        ? "Paused"
        : "Reading aloud";

  const detail = isError
    ? snapshot.error || "Speech synthesis could not start."
    : sourceSubtitle(snapshot.source, snapshot.engine, speakerLabel);

  return (
    <View
      testID="reading-aloud-bar"
      accessibilityRole="summary"
      accessibilityLabel="Reading aloud playback controls"
      style={[
        styles.bar,
        {
          backgroundColor: palette.card,
          borderColor: toneBorder,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={[styles.iconBadge]}>
          {isError ? (
            <AlertCircle size={15} color={tone} />
          ) : isLoading ? (
            <LoaderCircle size={15} color={tone} />
          ) : (
            <Volume2 size={15} color={tone} />
          )}
        </View>

        <View style={styles.copy}>
          <View style={styles.titleRow}>
            <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              {headline}
            </Text>
            {!isError && !isLoading ? (
              <Text testID="read-aloud-duration" style={[styles.timeSummary, { color: palette.muted }]}>
                {`${elapsedLabel} / ${totalLabel}`}
              </Text>
            ) : null}
          </View>
          <Text numberOfLines={1} style={[styles.subtitle, { color: isError ? palette.danger : palette.faint }]}>
            {detail}
          </Text>
        </View>

        {!isError && onChangeRate ? (
          <Pressable hitSlop={6}
            testID="read-aloud-rate"
            accessibilityRole="button"
            accessibilityLabel={`Playback speed ${rateLabel}`}
            onPress={() => onChangeRate(nextPlaybackRate(snapshot.rate))}
            style={[styles.rateBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <Text style={[styles.rateText, { color: palette.ink }]}>{rateLabel}</Text>
          </Pressable>
        ) : null}

        {!isError && !isLoading ? (
          <Pressable hitSlop={5}
            testID="read-aloud-toggle-pause"
            accessibilityRole="button"
            accessibilityLabel={isPaused ? "Resume reading aloud" : "Pause reading aloud"}
            accessibilityState={{ selected: isPaused }}
            onPress={onTogglePause}
            style={[styles.circleBtn, { backgroundColor: toneSoft }]}
          >
            {isPaused ? (
              <Play size={15} color={tone} fill={tone} />
            ) : (
              <Pause size={15} color={tone} />
            )}
          </Pressable>
        ) : null}

        <Pressable hitSlop={5}
          testID="read-aloud-stop"
          accessibilityRole="button"
          accessibilityLabel="Stop reading aloud"
          onPress={onStop}
          style={[styles.circleBtn, { backgroundColor: palette.raised, borderColor: palette.border, borderWidth: StyleSheet.hairlineWidth }]}
        >
          <Square size={12} color={palette.ink} fill={palette.ink} />
        </Pressable>
      </View>

      {!isError ? (
        <View style={styles.scrubberRow}>
          <Text style={[styles.scrubberTime, { color: palette.muted }]}>{elapsedLabel}</Text>
          <View
            testID="read-aloud-progress"
            accessibilityRole="progressbar"
            accessibilityLabel="Playback position"
            accessibilityValue={{ min: 0, max: 100, now: progressPct }}
            style={[styles.track, { backgroundColor: palette.raised }]}
          >
            <View
              style={[
                styles.fill,
                {
                  width: `${progressPct}%`,
                  backgroundColor: tone,
                },
              ]}
            />
          </View>
          <Text style={[styles.scrubberTime, { color: palette.faint }]}>{totalLabel}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  iconBadge: { width: 30,
    alignItems: "center",
    justifyContent: "center" },
  copy: { flex: 1, minWidth: 0, gap: 1 },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  title: { ...typography.body, fontWeight: "600" },
  timeSummary: { ...typography.support, fontVariant: ["tabular-nums"] },
  subtitle: { ...typography.support },
  rateBtn: {
    minHeight: 32,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  rateText: { ...typography.support, fontWeight: "600", fontVariant: ["tabular-nums"] },
  circleBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  scrubberRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  scrubberTime: { ...typography.support, fontWeight: "500", fontVariant: ["tabular-nums"] },
  track: {
    flex: 1,
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 3,
  },
});
