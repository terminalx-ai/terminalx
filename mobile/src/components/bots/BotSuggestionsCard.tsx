import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Play, Sparkles, X } from "lucide-react-native";
import { ago } from "@mobile/data/bots";
import type {
  BotSuggestion,
  BotsItemDeliveryResult,
  BotsSuggestionsResult,
  RpcMutationResult,
  SuggestionsStatus,
} from "@mobile/data/host-api";
import { Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { MONO_FONT } from "./BotToggleSwitch";

export interface BotSuggestionsCardProps {
  botName: string;
  suggestions: readonly BotSuggestion[];
  suggestionsResult: BotsSuggestionsResult | null;
  now: number;
  canDrive: boolean;
  connected: boolean;
  mutating: boolean;
  onStartSuggestion(
    suggestion: BotSuggestion,
  ): Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  onAfterChange?: () => void;
}

function readLookAroundStatus(result: BotsSuggestionsResult | null): SuggestionsStatus | null {
  const raw = result?.status;
  if (!raw || typeof raw !== "object") return null;
  return raw as SuggestionsStatus;
}

/**
 * Surfaces proactive `Look around` suggestions inside the Inspector `Work` view
 * with 1-tap `Start` and `Dismiss` actions (SuperDesign 45.07).
 */
export function BotSuggestionsCard({
  botName,
  suggestions,
  suggestionsResult,
  now,
  canDrive,
  connected,
  mutating,
  onStartSuggestion,
  onAfterChange,
}: BotSuggestionsCardProps) {
  const { palette } = useTheme();
  const [hiddenNumbers, setHiddenNumbers] = useState<Record<number, "started" | "dismissed">>({});
  const [startingNumber, setStartingNumber] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "success" | "muted" | "danger"; text: string } | null>(
    null,
  );

  const openSuggestions = suggestions.filter(
    (s) => s.state === "open" && !hiddenNumbers[s.number],
  );
  const status = readLookAroundStatus(suggestionsResult);
  const lookAround = status?.lookAround ?? null;

  if (openSuggestions.length === 0 && !feedback && !lookAround?.focus) {
    return null;
  }

  const controlsDisabled = !canDrive || !connected || mutating || startingNumber !== null;

  const handleStart = async (suggestion: BotSuggestion) => {
    setFeedback(null);
    setStartingNumber(suggestion.number);
    try {
      const res = await onStartSuggestion(suggestion);
      if (!res.ok) {
        setFeedback({ tone: "danger", text: res.message });
        return;
      }
      setHiddenNumbers((prev) => ({ ...prev, [suggestion.number]: "started" }));
      setFeedback({
        tone: "success",
        text: `Started "${suggestion.title}" in ${botName}'s backlog.`,
      });
      onAfterChange?.();
    } finally {
      setStartingNumber(null);
    }
  };

  const handleDismiss = (suggestion: BotSuggestion) => {
    setHiddenNumbers((prev) => ({ ...prev, [suggestion.number]: "dismissed" }));
    setFeedback({
      tone: "muted",
      text: `Dismissed "${suggestion.title}".`,
    });
  };

  return (
    <View testID="bot-suggestions-section" style={styles.root}>
      <View style={styles.headerRow}>
        <Sparkles size={13} color={palette.info} strokeWidth={2} />
        <Text accessibilityRole="header" style={[styles.heading, { color: palette.info }]}>
          {openSuggestions.length > 0
            ? `Look around · ${openSuggestions.length} SUGGESTION${openSuggestions.length === 1 ? "" : "S"}`
            : "Look around"}
        </Text>
      </View>

      {feedback ? (
        <View
          testID="suggestions-feedback"
          accessibilityLiveRegion="polite"
          style={[
            styles.feedbackBox,
            {
              backgroundColor:
                feedback.tone === "danger"
                  ? `${palette.danger}20`
                  : feedback.tone === "success"
                    ? "transparent"
                    : palette.raised,
              borderColor:
                feedback.tone === "danger"
                  ? `${palette.danger}55`
                  : feedback.tone === "success"
                    ? `${palette.success}55`
                    : palette.border,
            },
          ]}
        >
          <Text
            style={[
              styles.feedbackText,
              {
                color:
                  feedback.tone === "danger"
                    ? palette.danger
                    : feedback.tone === "success"
                      ? palette.success
                      : palette.muted,
              },
            ]}
          >
            {feedback.text}
          </Text>
        </View>
      ) : null}

      {openSuggestions.length > 0 ? (
        <Card testID="bot-suggestions-card">
          {openSuggestions.map((suggestion, index) => {
            const when = ago(suggestion.created, now);
            const busyHere = startingNumber === suggestion.number;
            return (
              <View
                key={suggestion.number}
                testID={`suggestion-card-${suggestion.number}`}
                style={[
                  styles.item,
                  index > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                  },
                ]}
              >
                <View style={styles.itemHead}>
                  <Text style={[styles.num, { color: palette.info }]}>
                    {`#${suggestion.number}`}
                  </Text>
                  <Text style={[styles.sourceLabel, { color: palette.muted }]}>
                    {suggestion.from.kind === "lookAround" ? "Look around" : suggestion.from.kind}
                  </Text>
                  {when ? (
                    <Text style={[styles.time, { color: palette.faint }]}>{when}</Text>
                  ) : null}
                </View>

                <Text style={[styles.title, { color: palette.ink }]}>{suggestion.title}</Text>
                {suggestion.why ? (
                  <Text style={[styles.why, { color: palette.muted }]}>{suggestion.why}</Text>
                ) : null}

                {canDrive ? (
                  <View style={styles.actions}>
                    <Pressable hitSlop={4}
                      testID={`suggestion-start-${suggestion.number}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Start suggestion: ${suggestion.title}`}
                      disabled={controlsDisabled}
                      onPress={() => void handleStart(suggestion)}
                      style={({ pressed }) => [
                        styles.startBtn,
                        {
                          backgroundColor: palette.accent,
                          opacity: controlsDisabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                        },
                      ]}
                    >
                      <Play size={12} color={palette.accentInk} strokeWidth={2.2} />
                      <Text style={[styles.startText, { color: palette.accentInk }]}>
                        {busyHere ? "Starting…" : "Start"}
                      </Text>
                    </Pressable>

                    <Pressable hitSlop={4}
                      testID={`suggestion-dismiss-${suggestion.number}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Dismiss suggestion: ${suggestion.title}`}
                      disabled={startingNumber !== null}
                      onPress={() => handleDismiss(suggestion)}
                      style={({ pressed }) => [
                        styles.dismissBtn,
                        {
                          backgroundColor: palette.raised,
                          borderColor: palette.border,
                          opacity: startingNumber !== null ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                        },
                      ]}
                    >
                      <X size={13} color={palette.muted} strokeWidth={2} />
                      <Text style={[styles.dismissText, { color: palette.muted }]}>Dismiss</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );
          })}
        </Card>
      ) : lookAround?.focus ? (
        <Card style={styles.focusCard}>
          <Text style={[styles.focusText, { color: palette.muted }]}>
            {`Focus: ${lookAround.focus}`}
          </Text>
        </Card>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 8 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginLeft: 4,
    marginTop: 4,
  },
  heading: {
    fontSize: 12,
    fontWeight: "600",
  },
  feedbackBox: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  feedbackText: { ...typography.body, fontWeight: "500" },
  item: { padding: 14, gap: 6 },
  itemHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  num: { ...typography.code, fontFamily: MONO_FONT, fontWeight: "600" },
  sourceLabel: { flex: 1, ...typography.support },
  time: { ...typography.support, fontVariant: ["tabular-nums"] },
  title: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  why: { ...typography.body },
  actions: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 6 },
  startBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 36,
    paddingHorizontal: 13,
    borderRadius: 10,
  },
  startText: { ...typography.body, fontWeight: "600" },
  dismissBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dismissText: { ...typography.body, fontWeight: "600" },
  focusCard: { padding: 12 },
  focusText: { ...typography.body },
});
