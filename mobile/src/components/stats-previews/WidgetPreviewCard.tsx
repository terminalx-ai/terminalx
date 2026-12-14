import { useEffect, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Lock, Shield, Smartphone } from "lucide-react-native";
import type { LockScreenShow } from "@mobile/notifications/model";
import type {
  UnifiedDashboardItem,
  UnifiedDashboardModel,
} from "@mobile/state/unified-dashboard";
import {
  buildWidgetSnapshot,
  MAX_WIDGET_SNAPSHOT_BYTES,
  serializeWidgetSnapshot,
  type WidgetSnapshot,
} from "@mobile/widgets/snapshot";
import { Card, StatusDot } from "@mobile/ui/primitives";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

/** Shared storage key where the latest privacy-redacted widget snapshot is synced. */
export const WIDGET_SNAPSHOT_STORAGE_KEY = "terminalx:widget-snapshot:v1";

/** Persists a privacy-redacted `WidgetSnapshot` (capped to 16 KiB) for WidgetKit / Glance bridges. */
export async function syncWidgetSnapshotToStorage(snapshot: WidgetSnapshot): Promise<string> {
  const serialized = serializeWidgetSnapshot(snapshot, MAX_WIDGET_SNAPSHOT_BYTES);
  await AsyncStorage.setItem(WIDGET_SNAPSHOT_STORAGE_KEY, serialized);
  return serialized;
}

export interface WidgetPreviewCardProps {
  source: Pick<UnifiedDashboardModel, "items"> | readonly UnifiedDashboardItem[];
  privacyMode: LockScreenShow;
  onPrivacyModeChange?(mode: LockScreenShow): void;
  maxEntries?: number;
  onPressEntry?(deepLink: string): void;
  /** When true, writes the redacted snapshot JSON to storage whenever inputs change. */
  autoSync?: boolean;
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
  testID?: string;
}

const PRIVACY_OPTIONS: readonly { id: LockScreenShow; label: string }[] = [
  { id: "everything", label: "Full" },
  { id: "sessionName", label: "Session name" },
  { id: "nothing", label: "Private" },
];

/**
 * PRO-643 Live Home & Lock Screen Widget Preview + Sync helper (Superdesign 43.04).
 *
 * Uses `buildWidgetSnapshot` so Lock-Screen privacy redaction (`"everything"`,
 * `"sessionName"`, `"nothing"`) is faithfully previewed and synced.
 */
export function WidgetPreviewCard({
  source,
  privacyMode,
  onPrivacyModeChange,
  maxEntries = 3,
  onPressEntry,
  autoSync = false,
  nowMs,
  testID = "widget-preview-card",
}: WidgetPreviewCardProps) {
  const { palette } = useTheme();

  const snapshot = useMemo(
    () => buildWidgetSnapshot(source, { privacyMode, maxEntries, nowMs }),
    [source, privacyMode, maxEntries, nowMs],
  );

  const serializedBytes = useMemo(() => {
    const json = serializeWidgetSnapshot(snapshot, MAX_WIDGET_SNAPSHOT_BYTES);
    return new TextEncoder().encode(json).length;
  }, [snapshot]);

  useEffect(() => {
    if (!autoSync) return;
    void syncWidgetSnapshotToStorage(snapshot).catch(() => undefined);
  }, [autoSync, snapshot]);

  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;

  const dotColorForLane = (lane: WidgetSnapshot["entries"][number]["lane"]) => {
    if (lane === "needs_you") return palette.warning;
    if (lane === "working") return palette.info;
    if (lane === "in_review") return palette.accent;
    return palette.success;
  };

  return (
    <View testID={testID} style={styles.wrap}>
      <View style={styles.sectionHeader}>
        <Text style={[styles.sectionTitle, { color: palette.muted }]}>
          HOME & LOCK SCREEN WIDGETS
        </Text>
        <View style={[styles.pill, { backgroundColor: palette.raised }]}>
          <Text style={[styles.pillText, { color: palette.muted }]}>WidgetKit · Glance</Text>
        </View>
      </View>

      {onPrivacyModeChange ? (
        <View style={[styles.privacyBar, { backgroundColor: palette.raised }]}>
          {PRIVACY_OPTIONS.map((opt) => {
            const selected = privacyMode === opt.id;
            return (
              <Pressable
                key={opt.id}
                testID={`widget-privacy-${opt.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => onPrivacyModeChange(opt.id)}
                style={[
                  styles.privacyItem,
                  selected && { backgroundColor: palette.card },
                ]}
              >
                <Text
                  style={[
                    styles.privacyText,
                    { color: selected ? palette.ink : palette.muted },
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Medium Home Widget Preview */}
      <Card testID="widget-home-preview" style={styles.widgetCard}>
        <View style={styles.widgetHeader}>
          <View style={styles.brandRow}>
            <Smartphone size={14} color={palette.accent} />
            <Text style={[styles.brandLabel, { color: palette.ink }]}>TerminalX</Text>
          </View>
          <View
            style={[
              styles.pill,
              {
                backgroundColor:
                  snapshot.counts.needsYou > 0 ? warningSoft : accentSoft,
              },
            ]}
          >
            <Text
              style={[
                styles.pillText,
                {
                  color:
                    snapshot.counts.needsYou > 0 ? palette.warning : palette.accent,
                },
              ]}
            >
              {snapshot.headline}
            </Text>
          </View>
        </View>

        {snapshot.entries.length > 0 ? (
          <View style={styles.entryList}>
            {snapshot.entries.map((entry) => (
              <Pressable
                key={entry.id}
                testID={`widget-entry-${entry.id}`}
                accessibilityRole={onPressEntry ? "button" : "text"}
                disabled={!onPressEntry}
                onPress={onPressEntry ? () => onPressEntry(entry.deepLink) : undefined}
                style={({ pressed }) => [
                  styles.entryRow,
                  {
                    backgroundColor: palette.raised,
                    opacity: pressed && onPressEntry ? 0.75 : 1,
                  },
                ]}
              >
                <StatusDot color={dotColorForLane(entry.lane)} />
                <View style={styles.entryCopy}>
                  <Text
                    numberOfLines={1}
                    style={[styles.entryTitle, { color: palette.ink }]}
                  >
                    {entry.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.entrySubtitle, { color: palette.muted }]}
                  >
                    {entry.subtitle
                      ? `${entry.statusLabel} · ${entry.subtitle}`
                      : entry.statusLabel}
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>
        ) : (
          <Text style={[styles.emptyCopy, { color: palette.muted }]}>
            {snapshot.subheadline}
          </Text>
        )}

        <View style={[styles.widgetFooter, { borderTopColor: palette.border }]}>
          <Text style={[styles.footerText, styles.tabular, { color: palette.muted }]}>
            {`${snapshot.counts.active} active ${snapshot.counts.active === 1 ? "session" : "sessions"}`}
          </Text>
          <Text style={[styles.footerText, styles.tabular, { color: palette.faint }]}>
            {`${serializedBytes} B synced`}
          </Text>
        </View>
      </Card>

      {/* Lock Screen Compact Preview */}
      <Card testID="widget-lock-preview" style={styles.lockCard}>
        <View style={styles.lockTop}>
          <View style={styles.brandRow}>
            {snapshot.redacted ? (
              <Lock size={13} color={palette.info} />
            ) : (
              <Shield size={13} color={palette.accent} />
            )}
            <Text style={[styles.lockLabel, { color: palette.muted }]}>
              {privacyMode === "nothing"
                ? "Lock · Private"
                : privacyMode === "sessionName"
                  ? "Lock · Session name"
                  : "Lock · Full"}
            </Text>
          </View>
          <View style={[styles.pill, { backgroundColor: infoSoft }]}>
            <Text style={[styles.pillText, { color: palette.info }]}>
              {snapshot.redacted ? "Redacted" : "Detailed"}
            </Text>
          </View>
        </View>
        <Text style={[styles.lockHeadline, { color: palette.ink }]}>
          {snapshot.headline}
        </Text>
        <Text numberOfLines={1} style={[styles.lockSubheadline, { color: palette.muted }]}>
          {snapshot.subheadline}
        </Text>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 10 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: { fontSize: 12, fontWeight: "600", letterSpacing: 0.7 },
  privacyBar: { flexDirection: "row", padding: 3, borderRadius: 10 },
  privacyItem: {
    flex: 1,
    minHeight: 34,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  privacyText: { fontSize: 12, fontWeight: "600" },
  widgetCard: { padding: 14, gap: 10 },
  widgetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  brandRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  brandLabel: { fontSize: 14, fontWeight: "700" },
  pill: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 2 },
  pillText: { fontSize: 11, fontWeight: "600" },
  entryList: { gap: 6 },
  entryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
  },
  entryCopy: { flex: 1, minWidth: 0, gap: 2 },
  entryTitle: { fontSize: 13, fontWeight: "600" },
  entrySubtitle: { fontSize: 12 },
  emptyCopy: { fontSize: 13, lineHeight: 18 },
  widgetFooter: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerText: { fontSize: 11, fontWeight: "500" },
  lockCard: { padding: 12, gap: 4 },
  lockTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 2,
  },
  lockLabel: { fontSize: 12, fontWeight: "600" },
  lockHeadline: { fontSize: 15, fontWeight: "700" },
  lockSubheadline: { fontSize: 13 },
  tabular: { fontVariant: ["tabular-nums"] },
});
