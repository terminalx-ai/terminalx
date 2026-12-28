import { Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Activity, Check, Layers, Plus } from "lucide-react-native";
import type { MachineTone, PairedMachine } from "@mobile/state/machines";
import { MachineGlyph } from "@mobile/ui/DeviceMenu";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme, type Palette } from "@mobile/ui/theme";

export interface MachineSwitcherPoolSummary {
  onlineCount: number;
  totalPooled: number;
  maxSecondaryHosts: number;
  secondaryCount: number;
  cloudCount: number;
  stoppedCloudCount: number;
  idleThrottled?: boolean;
}

export interface PooledMachineInfo {
  role: "foreground" | "secondary";
  stage: string;
  sessionCount: number;
  transport: "direct" | "relay" | null;
}

export interface MachineSwitcherProps {
  machines: PairedMachine[];
  top: number;
  onChoose(machine: PairedMachine): void;
  onAdd(): void;
  onClose(): void;
  /** True when "All machines & Cloud" unified mode is active (PRO-637). */
  allSelected?: boolean;
  /** Handler to activate "All machines & Cloud" unified mode. */
  onChooseAll?: () => void;
  /** Optional connection pool & cloud summary for badge/subtitle. */
  poolSummary?: MachineSwitcherPoolSummary | null;
  /** Force displaying the "All machines & Cloud" row even with 1 machine and 0 cloud workspaces. */
  showAllOption?: boolean;
  /** Optional per-host pool metadata for live/summary-sync badges. */
  pooledByHostId?: Readonly<Record<string, PooledMachineInfo>>;
}

/**
 * "Switch machine" (PRO-465, 22.08; updated for PRO-637, 37.02): the dropdown
 * under the machine's name at the top of Sessions.
 *
 * When multiple machines or Cloud Workspaces exist (or unified mode is active),
 * surfaces "All machines & Cloud" at the top along with the HostConnectionPool
 * status badge and live telemetry strip. Lists paired machines with their state,
 * dimming offline hosts; "Add a machine" at the end opens pairing.
 */
export function MachineSwitcher({
  machines,
  top,
  onChoose,
  onAdd,
  onClose,
  allSelected = false,
  onChooseAll,
  poolSummary = null,
  showAllOption = false,
  pooledByHostId,
}: MachineSwitcherProps) {
  const { palette } = useTheme();
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const maxPanelHeight = Math.max(220, windowHeight - top - Math.max(insets.bottom, 16) - 16);
  const hasCloud = (poolSummary?.cloudCount ?? 0) > 0;
  const showAll = Boolean(onChooseAll) && (showAllOption || allSelected || machines.length > 1 || hasCloud);

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.selected;
  const successSoft = paletteTint(palette.success, "26") ?? palette.raised;
  const infoSoft = paletteTint(palette.info, "26") ?? palette.raised;

  const onlinePaired = poolSummary
    ? poolSummary.onlineCount
    : machines.filter((m) => m.tone === "connected" || m.tone === "online").length;
  const poolTotal = poolSummary ? Math.max(poolSummary.totalPooled, machines.length) : machines.length;
  const cloudCount = poolSummary?.cloudCount ?? 0;
  const stoppedCloudCount = poolSummary?.stoppedCloudCount ?? 0;

  const allSubtitleParts: string[] = [
    `${onlinePaired} paired online`,
    ...(cloudCount > 0
      ? [`${cloudCount} cloud${stoppedCloudCount > 0 ? " (0 auto-woken)" : ""}`]
      : []),
  ];
  const allSubtitle = allSubtitleParts.join(" · ");

  return (
    <Modal visible transparent statusBarTranslucent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable accessibilityLabel="Close" accessibilityRole="button" style={StyleSheet.absoluteFill} onPress={onClose} />
        <View testID="machine-switcher" accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.panel, { top, maxHeight: maxPanelHeight, backgroundColor: palette.card, borderColor: palette.border }]}>
          <View style={styles.headerRow}>
            <Text accessibilityRole="header" style={[styles.caption, { color: palette.muted }]}>Switch machine</Text>
            {showAll && poolTotal > 0 ? (
              <View testID="machine-switcher-pool-badge" style={styles.poolBadge}>
                <View style={[styles.poolDot, { backgroundColor: onlinePaired > 0 ? palette.success : palette.muted }]} />
                <Text style={[styles.poolBadgeText, { color: onlinePaired > 0 ? palette.success : palette.muted }]}>
                  {`Pool ${onlinePaired}/${poolTotal} online`}
                </Text>
              </View>
            ) : null}
          </View>

          <ScrollView bounces={false} style={styles.listScroll}>

          {showAll ? (
            <>
              <Pressable
                testID="switch-to-all"
                accessibilityRole="button"
                accessibilityLabel={`All machines & Cloud, ${allSubtitle}`}
                accessibilityState={{ selected: allSelected }}
                onPress={onChooseAll}
                style={({ pressed }) => [
                  styles.row,
                  { borderTopColor: palette.border },
                  allSelected && { backgroundColor: accentSoft },
                  pressed && { backgroundColor: palette.raised },
                ]}
              >
                <View style={[styles.allIconBox, { backgroundColor: allSelected ? palette.card : accentSoft }]}>
                  <Layers size={18} color={palette.accent} strokeWidth={1.9} />
                </View>
                <View style={styles.copy}>
                  <Text numberOfLines={1} style={[styles.name, { color: palette.ink }]}>All machines &amp; Cloud</Text>
                  <Text numberOfLines={1} style={[styles.state, { color: allSelected ? palette.accent : palette.muted }]}>
                    {allSubtitle}
                  </Text>
                </View>
                {allSelected ? <Check size={18} color={palette.accent} strokeWidth={2} /> : null}
              </Pressable>

              {allSelected && poolSummary ? (
                <View testID="machine-switcher-telemetry" style={[styles.telemetry, { backgroundColor: palette.raised, borderTopColor: palette.border }]}>
                  <Activity size={13} color={palette.success} strokeWidth={2} />
                  <Text numberOfLines={1} style={[styles.telemetryText, { color: palette.muted }]}>
                    {`1 foreground · ${poolSummary.secondaryCount} summary sync${poolSummary.idleThrottled ? " · idle throttle on" : ""}`}
                  </Text>
                </View>
              ) : null}
            </>
          ) : null}

          {machines.map((machine) => {
            const blocked = machine.connectBlocked !== null && !machine.active;
            const state = shortState(machine);
            const selected = machine.active && !allSelected;
            const pooled = pooledByHostId?.[machine.id];
            const showLivePill = allSelected && pooled?.stage === "connected";
            return (
              <Pressable
                key={machine.id}
                testID={`switch-to-${machine.id}`}
                accessibilityRole="button"
                accessibilityLabel={`${machine.name}, ${state}`}
                accessibilityHint={blocked ? machine.connectBlocked ?? undefined : undefined}
                accessibilityState={{ selected, disabled: blocked }}
                disabled={blocked}
                onPress={() => onChoose(machine)}
                style={({ pressed }) => [styles.row, { borderTopColor: palette.border }, blocked && styles.off, pressed && { backgroundColor: palette.raised }]}
              >
                <MachineGlyph icon={machine.icon} color={palette.ink} />
                <View style={styles.copy}>
                  <Text numberOfLines={1} style={[styles.name, { color: palette.ink }]}>{machine.name}</Text>
                  <Text numberOfLines={1} style={[styles.state, { color: toneColor(machine.tone, palette) }]}>{state}</Text>
                </View>
                {selected ? <Check size={18} color={palette.accent} strokeWidth={2} /> : null}
                {showLivePill ? (
                  <View style={[styles.rolePill, { backgroundColor: pooled.role === "foreground" ? successSoft : infoSoft }]}>
                    <Text style={[styles.rolePillText, { color: pooled.role === "foreground" ? palette.success : palette.info }]}>
                      {pooled.role === "foreground" ? "Live" : "Sync"}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
          <Pressable accessibilityRole="button" accessibilityLabel="Add a machine" onPress={onAdd} style={({ pressed }) => [styles.row, styles.add, { borderTopColor: palette.border }, pressed && { backgroundColor: palette.raised }]}>
            <Plus size={18} color={palette.accent} />
            <Text style={[styles.addText, { color: palette.accent }]}>Add a machine</Text>
          </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

/** The list's state line, without the Machines tab's "tap to switch" (a tap here always switches). */
export function shortState(machine: PairedMachine): string {
  return machine.state.replace(/ · tap to switch$/, "");
}

function toneColor(tone: MachineTone, palette: Palette) {
  return tone === "connected" ? palette.success : tone === "attention" ? palette.warning : palette.muted;
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.35)" },
  panel: { position: "absolute", left: 12, right: 44, maxWidth: 360, borderRadius: 16, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 18, shadowOffset: { width: 0, height: 8 }, elevation: 12 },
  listScroll: { flexGrow: 0 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 8 },
  caption: { fontSize: 12, fontWeight: "600", letterSpacing: 0.8, textTransform: "uppercase" },
  poolBadge: { flexDirection: "row", alignItems: "center", gap: 5 },
  poolDot: { width: 6, height: 6, borderRadius: 3 },
  poolBadgeText: { fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  allIconBox: { width: 34, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  telemetry: { paddingHorizontal: 14, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: "row", alignItems: "center", gap: 6 },
  telemetryText: { flex: 1, fontSize: 11.5, fontWeight: "500" },
  row: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 9, flexDirection: "row", alignItems: "center", gap: 12, borderTopWidth: StyleSheet.hairlineWidth },
  off: { opacity: 0.45 },
  copy: { flex: 1, gap: 1 },
  name: { fontSize: 16, fontWeight: "600" },
  state: { fontSize: 13 },
  rolePill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  rolePillText: { fontSize: 11, fontWeight: "600" },
  add: { minHeight: 48, gap: 10 },
  addText: { fontSize: 16 },
});
