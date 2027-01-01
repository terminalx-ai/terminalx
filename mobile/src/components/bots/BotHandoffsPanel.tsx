import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AlertCircle, ArrowRight, Square } from "lucide-react-native";
import { ago, type Bot } from "@mobile/data/bots";
import type {
  BotsHandoffActionParams,
  BotsHandoffActionResult,
  BotsHandoffsResult,
  RpcMutationResult,
} from "@mobile/data/host-api";
import { countPendingHandoffs } from "@mobile/data/use-bots-manage";
import { Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { MONO_FONT } from "./BotToggleSwitch";

const CLOSED_STATES = new Set(["answered", "failed", "stopped"]);

export interface BotHandoffsPanelProps {
  handoffs: BotsHandoffsResult | null;
  botsById?: ReadonlyMap<string, Pick<Bot, "id" | "name" | "roleTemplateId">>;
  canDrive: boolean;
  connected: boolean;
  mutating: boolean;
  onHandoffAction(
    params: BotsHandoffActionParams,
  ): Promise<RpcMutationResult<BotsHandoffActionResult>>;
}

/**
 * Bot Handoffs inspection & control list (stop open handoffs, inspect details, resend undelivered messages) (38.04).
 */
export function BotHandoffsPanel({
  handoffs,
  botsById,
  canDrive,
  connected,
  mutating,
  onHandoffAction,
}: BotHandoffsPanelProps) {
  const { palette } = useTheme();
  const [inspected, setInspected] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!handoffs) return null;
  const counts = countPendingHandoffs(handoffs);
  const list = handoffs.handoffs;
  const undelivered = handoffs.undelivered ?? [];
  if (list.length === 0 && undelivered.length === 0) return null;

  const botName = (id: string) => botsById?.get(id)?.name ?? id;
  const controlsDisabled = !canDrive || !connected || mutating;

  const runAction = async (params: BotsHandoffActionParams) => {
    setError(null);
    const res = await onHandoffAction(params);
    if (!res.ok) setError(res.message);
  };

  return (
    <View testID="bot-handoffs-panel" style={styles.section}>
      <View style={styles.headerRow}>
        <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
          {`Bot handoffs · ${counts.openHandoffs} open`}
        </Text>
        <Text style={[styles.meta, { color: palette.faint }]}>
          {`Max depth ${handoffs.maxDepth}`}
        </Text>
      </View>

      {error ? (
        <Text accessibilityLiveRegion="polite" style={[styles.error, { color: palette.danger }]}>
          {error}
        </Text>
      ) : null}

      <Card>
        {list.map((handoff, index) => {
          const isOpen = !CLOSED_STATES.has(handoff.state);
          const isExpanded = inspected === handoff.number;
          const badgeColor =
            handoff.state === "waiting"
              ? palette.warning
              : handoff.state === "working"
                ? palette.info
                : handoff.state === "answered"
                  ? palette.success
                  : palette.muted;
          return (
            <View
              key={handoff.number}
              testID={`handoff-row-${handoff.number}`}
              style={[
                styles.row,
                index > 0 && {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: palette.border,
                },
              ]}
            >
              <View style={styles.rowHead}>
                <View style={styles.routeRow}>
                  <Text numberOfLines={1} style={[styles.routeName, { color: palette.ink }]}>
                    {botName(handoff.from)}
                  </Text>
                  <ArrowRight size={13} color={palette.muted} />
                  <Text numberOfLines={1} style={[styles.routeName, { color: palette.ink }]}>
                    {botName(handoff.to)}
                  </Text>
                </View>
                <View style={[styles.badge]}>
                  <Text style={[styles.badgeText, { color: badgeColor }]}>{handoff.state}</Text>
                </View>
              </View>

              <Text style={[styles.title, { color: palette.ink }]}>{handoff.title}</Text>
              <Text style={[styles.sub, { color: palette.muted }]}>
                {[
                  `Handoff #${handoff.number}`,
                  `Depth ${handoff.depth}/${handoffs.maxDepth}`,
                  handoff.scope ? `Scope: ${handoff.scope}` : null,
                  handoff.modified ? ago(handoff.modified) : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>

              {isExpanded ? (
                <View
                  testID={`handoff-detail-${handoff.number}`}
                  style={[
                    styles.detailBox,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  {handoff.note ? (
                    <Text style={[styles.detailLine, { color: palette.ink }]}>
                      {`Note: ${handoff.note}`}
                    </Text>
                  ) : null}
                  {handoff.due ? (
                    <Text style={[styles.detailLine, { color: palette.muted }]}>
                      {`Due: ${handoff.due}`}
                    </Text>
                  ) : null}
                  {handoff.answer?.text ? (
                    <Text style={[styles.detailLine, { color: palette.ink }]}>
                      {`Reply: ${handoff.answer.text}`}
                    </Text>
                  ) : (
                    <Text style={[styles.detailLine, { color: palette.muted }]}>
                      {handoff.waitingMessages > 0
                        ? `${handoff.waitingMessages} waiting message(s)`
                        : "No reply recorded yet."}
                    </Text>
                  )}
                </View>
              ) : null}

              <View style={styles.actions}>
                <Pressable hitSlop={4}
                  testID={`handoff-inspect-${handoff.number}`}
                  accessibilityRole="button"
                  onPress={() => setInspected(isExpanded ? null : handoff.number)}
                  style={[styles.btn, { backgroundColor: palette.raised }]}
                >
                  <Text style={[styles.btnText, { color: palette.ink }]}>
                    {isExpanded ? "Hide" : "Inspect"}
                  </Text>
                </Pressable>
                {isOpen && canDrive ? (
                  <Pressable hitSlop={4}
                    testID={`handoff-stop-${handoff.number}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Stop handoff #${handoff.number}`}
                    disabled={controlsDisabled}
                    onPress={() => void runAction({ action: "stop", number: handoff.number })}
                    style={({ pressed }) => [
                      styles.btn,
                      {
                        backgroundColor: `${palette.danger}22`,
                        opacity: controlsDisabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                      },
                    ]}
                  >
                    <Square size={12} color={palette.danger} />
                    <Text style={[styles.btnText, { color: palette.danger }]}>Stop</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
        })}

        {undelivered.map((msg, idx) => (
          <View
            key={msg.id}
            testID={`handoff-undelivered-${msg.id}`}
            style={[
              styles.undeliveredRow,
              (list.length > 0 || idx > 0) && {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: palette.border,
              },
              { backgroundColor: "transparent" },
            ]}
          >
            <AlertCircle size={15} color={palette.warning} />
            <View style={styles.undeliveredInfo}>
              <Text numberOfLines={1} style={[styles.undeliveredTitle, { color: palette.ink }]}>
                {`${botName(msg.from)} → ${botName(msg.to)} (${msg.kind})`}
              </Text>
              <Text numberOfLines={2} style={[styles.undeliveredMeta, { color: palette.muted }]}>
                {`${msg.error || "Not delivered"} · ${msg.tries} ${msg.tries === 1 ? "try" : "tries"}`}
              </Text>
            </View>
            {canDrive ? (
              <Pressable hitSlop={4}
                testID={`handoff-resend-${msg.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Resend message ${msg.id}`}
                disabled={controlsDisabled}
                onPress={() => void runAction({ action: "resend", message: msg.id })}
                style={({ pressed }) => [
                  styles.btn,
                  {
                    backgroundColor: palette.card,
                    opacity: controlsDisabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <Text style={[styles.btnText, { color: palette.warning }]}>Resend</Text>
              </Pressable>
            ) : null}
          </View>
        ))}
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 8 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionHeader: { ...typography.support, fontWeight: "600" },
  meta: { ...typography.code, fontFamily: MONO_FONT },
  error: { ...typography.body, paddingHorizontal: 4 },
  row: { padding: 14, gap: 8 },
  rowHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  routeRow: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  routeName: { ...typography.body, fontWeight: "600", flexShrink: 1 },
  badge: {  },
  badgeText: { ...typography.support, fontWeight: "600", textTransform: "capitalize" },
  title: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  sub: { ...typography.support },
  detailBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 4,
  },
  detailLine: { ...typography.support },
  actions: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2 },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
  },
  btnText: { ...typography.body, fontWeight: "600" },
  undeliveredRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 14,
  },
  undeliveredInfo: { flex: 1, gap: 2 },
  undeliveredTitle: { ...typography.body, fontWeight: "600" },
  undeliveredMeta: { ...typography.support },
});
