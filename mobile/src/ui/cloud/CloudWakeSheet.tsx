import { useEffect, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Play, Power, SquareTerminal } from "lucide-react-native";
import type { CloudProviderSetup, CloudWorkspace } from "@mobile/cloud/api";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { idleValue, sizeDetail } from "@mobile/cloud/launch";
import { Notice } from "@mobile/ui/Notice";
import { priceText } from "@mobile/ui/PriceLines";
import { useTheme } from "@mobile/ui/theme";

export interface CloudWakeSheetProps {
  visible: boolean;
  catalog?: CloudCatalog | null;
  workspace: Pick<CloudWorkspace, "id" | "orgId" | "name" | "provider" | "idleSuspendMinutes" | "machineClassId">;
  organizationName: string;
  /** What the user tapped (e.g. "Open live terminal", "Upload attachments & send"). */
  actionLabel: string;
  /** Primary button label (e.g. "Start workspace & open terminal"). */
  confirmLabel: string;
  /** Optional override for compute size text. */
  computeSize?: string | null;
  /** Optional override for hourly rate text. */
  hourlyRate?: string | null;
  /** Whether the wake call is currently running. */
  waking?: boolean;
  /** Error text from the last wake attempt. */
  error?: string | null;
  /** Whether this user can wake compute. */
  canWake?: boolean;
  /** Explanation when `canWake` is false (e.g. viewer). */
  blockedMessage?: string | null;
  onConfirm(): void;
  onClose(): void;
}

/**
 * Stopped-workspace wake confirmation sheet (PRO-632, board 32.02).
 * Shown before any mutating action or Terminal tap wakes a stopped workspace:
 * displays compute size, active hourly rate, and auto-stop policy so users
 * confirm billing explicitly and can stay offline reading saved chat.
 */
export function CloudWakeSheet({
  visible,
  catalog,
  workspace,
  organizationName,
  actionLabel,
  confirmLabel,
  computeSize: computeSizeProp,
  hourlyRate: hourlyRateProp,
  waking = false,
  error = null,
  canWake = true,
  blockedMessage = null,
  onConfirm,
  onClose,
}: CloudWakeSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [setup, setSetup] = useState<CloudProviderSetup | null>(null);

  // Read-only provider catalog fetch when the sheet opens to show live compute size & hourly rate.
  // Never calls resume/open/enqueue — strictly zero passive wake.
  useEffect(() => {
    if (!visible || (computeSizeProp && hourlyRateProp)) return;
    const providerSetup = catalog?.api?.providerSetup;
    if (typeof providerSetup !== "function") return;
    let active = true;
    void providerSetup
      .call(catalog!.api, workspace.orgId, workspace.provider)
      .then((result) => {
        if (active) setSetup(result);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [catalog, computeSizeProp, hourlyRateProp, visible, workspace.orgId, workspace.provider]);

  if (!visible) return null;

  const matchedClass =
    setup?.machineClasses.find((item) => item.id === workspace.machineClassId) ??
    setup?.machineClasses.find((item) => item.id === setup.defaults.machineClassId) ??
    null;

  const computeSize =
    computeSizeProp ??
    (matchedClass ? `${matchedClass.label} · ${sizeDetail(matchedClass)}` : workspace.machineClassId ?? "Standard compute");

  const hourlyRate =
    hourlyRateProp ??
    (matchedClass?.activeHourlyMicros != null && setup
      ? `${priceText(matchedClass.activeHourlyMicros, setup.currency)} / hr`
      : "Billed by provider while running");

  const idleMinutes = workspace.idleSuspendMinutes ?? setup?.defaults.idleSuspendMinutes ?? null;
  const autoStopText =
    idleMinutes === 0
      ? "Disabled · always on"
      : idleMinutes != null
        ? `Suspends ${idleValue(idleMinutes).toLowerCase()} idle`
        : "Provider default auto-stop";

  const dismiss = waking ? undefined : onClose;

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={dismiss}>
      <View style={styles.backdrop}>
        <Pressable
          testID="cloud-wake-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Stay offline"
          disabled={waking}
          onPress={dismiss}
          style={styles.scrim}
        />
        <View
          testID="cloud-wake-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={dismiss}
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.border,
              paddingBottom: insets.bottom + 18,
            },
          ]}
        >
        <View style={styles.handleRow}>
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />
        </View>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.body}>
          <View style={styles.headerRow}>
            <View
              style={[
                styles.powerIcon,
                { backgroundColor: `${palette.accent}24`, borderColor: `${palette.accent}55` },
              ]}
            >
              <Power size={20} color={palette.accent} />
            </View>
            <View style={styles.headerCopy}>
              <View style={styles.titleRow}>
                <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                  Start this workspace?
                </Text>
                <View style={[styles.stoppedPill, { backgroundColor: `${palette.warning}24` }]}>
                  <Text style={[styles.stoppedPillText, { color: palette.warning }]}>Stopped</Text>
                </View>
              </View>
              <Text style={[styles.description, { color: palette.muted }]}>
                {actionLabel} starts{" "}
                <Text style={{ color: palette.ink, fontWeight: "600" }}>{workspace.name}</Text> and bills{" "}
                <Text style={{ color: palette.ink, fontWeight: "600" }}>{organizationName}</Text> while it runs.
              </Text>
            </View>
          </View>

          {/* Compute & Billing Transparency Card */}
          <View
            testID="cloud-wake-billing-card"
            style={[styles.card, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <View style={styles.factRow}>
              <Text style={[styles.factLabel, { color: palette.muted }]}>Action</Text>
              <View style={styles.factValueRow}>
                <SquareTerminal size={14} color={palette.accent} />
                <Text style={[styles.factValueStrong, { color: palette.ink }]}>{actionLabel}</Text>
              </View>
            </View>
            <View style={[styles.factRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}>
              <Text style={[styles.factLabel, { color: palette.muted }]}>Compute size</Text>
              <Text style={[styles.factValue, { color: palette.ink }]}>{computeSize}</Text>
            </View>
            <View style={[styles.factRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}>
              <Text style={[styles.factLabel, { color: palette.muted }]}>Active hourly rate</Text>
              <Text testID="cloud-wake-hourly-rate" style={[styles.rateValue, { color: palette.accent }]}>
                {hourlyRate}
              </Text>
            </View>
            <View style={[styles.factRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}>
              <Text style={[styles.factLabel, { color: palette.muted }]}>Auto-stop policy</Text>
              <Text testID="cloud-wake-autostop" style={[styles.factValue, { color: palette.ink }]}>
                {autoStopText}
              </Text>
            </View>
          </View>

          {error ? <Notice testID="cloud-wake-error" tone="danger" text={error} /> : null}
          {!canWake && blockedMessage ? (
            <Notice testID="cloud-wake-blocked" tone="info" text={blockedMessage} />
          ) : null}

          <View style={styles.actions}>
            {canWake ? (
              <Pressable
                testID="cloud-wake-confirm"
                accessibilityRole="button"
                accessibilityLabel={waking ? "Starting workspace" : confirmLabel}
                accessibilityState={{ disabled: waking }}
                disabled={waking}
                onPress={onConfirm}
                style={({ pressed }) => [
                  styles.primaryButton,
                  {
                    backgroundColor: palette.accent,
                    opacity: waking ? 0.55 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Play size={16} color={palette.accentInk} />
                <Text style={[styles.primaryButtonText, { color: palette.accentInk }]}>
                  {waking ? "Starting workspace…" : confirmLabel}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              testID="cloud-wake-cancel"
              accessibilityRole="button"
              accessibilityLabel="Stay offline, keep reading saved chat"
              disabled={waking}
              onPress={onClose}
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  opacity: waking ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[styles.secondaryButtonText, { color: palette.ink }]}>
                Stay offline · Keep reading saved chat
              </Text>
            </Pressable>
          </View>
        </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.56)" },
  scrim: { flex: 1 },
  sheet: {
    maxHeight: "88%",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  handleRow: { alignItems: "center", paddingBottom: 10 },
  handle: { width: 38, height: 4, borderRadius: 2, opacity: 0.55 },
  scroll: { flexGrow: 0 },
  body: { gap: 14 },
  headerRow: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  powerIcon: {
    width: 42,
    height: 42,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  headerCopy: { flex: 1, minWidth: 0, gap: 4 },
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  title: { fontSize: 17, fontWeight: "600", lineHeight: 22 },
  stoppedPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999 },
  stoppedPillText: { fontSize: 11, fontWeight: "600", lineHeight: 15 },
  description: { fontSize: 14, lineHeight: 20 },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  factRow: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  factLabel: { fontSize: 13, lineHeight: 18 },
  factValueRow: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 },
  factValueStrong: { fontSize: 13, fontWeight: "600", lineHeight: 18, textAlign: "right", flexShrink: 1 },
  factValue: { fontSize: 13, fontWeight: "500", lineHeight: 18, textAlign: "right", flexShrink: 1, fontVariant: ["tabular-nums"] },
  rateValue: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
    lineHeight: 18,
    textAlign: "right",
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontVariant: ["tabular-nums"],
  },
  actions: { gap: 8, paddingTop: 2 },
  primaryButton: {
    minHeight: 46,
    borderRadius: 14,
    paddingHorizontal: 16,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  primaryButtonText: { fontSize: 15, fontWeight: "600", textAlign: "center", flexShrink: 1 },
  secondaryButton: {
    minHeight: 44,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryButtonText: { fontSize: 14, fontWeight: "600", textAlign: "center" },
});
