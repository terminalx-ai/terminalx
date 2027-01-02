import { typography } from "@mobile/ui/typography";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Check, ChevronRight } from "lucide-react-native";
import type { TightestLimit } from "@mobile/data/usage-limits";
import type { ConnectionState } from "@mobile/state/connection-view";
import { agentsLine, type FleetMachine } from "@mobile/state/fleet";
import { ConnectionLine } from "@mobile/ui/ConnectionLine";
import { DeviceOptionsButton, MachineGlyph } from "@mobile/ui/DeviceMenu";
import { MeterRow } from "@mobile/ui/Meter";
import { StatusDot } from "@mobile/ui/primitives";
import { maxScaleFor, useLargeText } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";

/** From here a resource is not only busy: there is hardly any of it left. */
const NEARLY_FULL = 90;

/** What a machine is doing now, in words: what its agents do once it has said so, else its connection. */
function lineOf(entry: FleetMachine): string {
  return entry.connected ? agentsLine(entry) ?? "Connected" : entry.machine.state;
}

/**
 * One paired machine: what it is doing and how much of it is in use. A tap uses it, or opens it beside the list on a
 * tablet; "…" or a long press opens its menu. The one in use has an edge, which marks what is picked among cards.
 */
export function MachineTile({ entry, connection, marked, selected = false, onPress, onMenu }: {
  entry: FleetMachine;
  connection: ConnectionState;
  /** Say which machine is in use: there is another one to tell it from. */
  marked: boolean;
  selected?: boolean;
  onPress(): void;
  onMenu(): void;
}) {
  const { palette } = useTheme();
  const large = useLargeText();
  const { machine, connected, vitals } = entry;
  const inUse = machine.active && marked;
  const line = lineOf(entry);
  const full = (vitals?.memory ?? 0) >= NEARLY_FULL ? "memory nearly full" : null;
  const said = [vitals?.cpu != null && `CPU ${Math.round(vitals.cpu)}%`, vitals?.memory != null && `memory ${Math.round(vitals.memory)}%`].filter(Boolean);
  // The machine in use says its connection in the words every screen uses (#983).
  const connecting = machine.active && !connected && connection !== "none" && connection !== "held" && connection !== "connected";
  return <View style={[styles.tile, { backgroundColor: selected ? palette.selected : palette.quiet, borderColor: inUse ? palette.ink : "transparent" }]}>
    {/* The tile and its button are siblings, so each is its own accessibility element (a button inside a pressable row is hidden from VoiceOver). */}
    <Pressable testID={`machine-row-${machine.id}`} accessibilityRole="button" accessibilityLabel={[`${machine.name}${machine.active ? ", active" : ""}`, line, full, ...said].filter(Boolean).join(", ")}
      accessibilityActions={[{ name: "options", label: "Device options" }]} onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "options") onMenu(); }}
      onPress={onPress} onLongPress={onMenu} style={({ pressed }) => [styles.body, pressed && { backgroundColor: palette.raised }]}>
      <View style={styles.head}>
        <MachineGlyph icon={machine.icon} color={connected || machine.active ? palette.ink : palette.muted} size={22} />
        <View style={styles.who}>
          <Text numberOfLines={large ? 2 : 1} style={[styles.name, { color: connected || machine.active ? palette.ink : palette.muted }]}>{machine.name}</Text>
          {connecting ? <ConnectionLine state={connection} /> : <View style={styles.line}>
            {connected ? <StatusDot color={palette.success} /> : machine.tone === "attention" ? <StatusDot color={palette.warning} /> : null}
            <Text numberOfLines={large ? undefined : 1} style={[styles.state, { color: !connected && machine.tone === "attention" ? palette.warning : palette.muted }]}>{line}{full ? <Text style={{ color: palette.warning }}>{` · ${full}`}</Text> : null}</Text>
          </View>}
          {inUse && large ? <InUse /> : null}
        </View>
        {inUse && !large ? <InUse /> : null}
      </View>
      {vitals && (vitals.cpu !== null || vitals.memory !== null) ? <View testID={`machine-vitals-${machine.id}`} style={[styles.vitals, large && styles.stacked]}>
        {vitals.cpu !== null ? <Vital label="CPU" percent={vitals.cpu} /> : null}
        {vitals.memory !== null ? <Vital label="Memory" percent={vitals.memory} /> : null}
      </View> : null}
    </Pressable>
    <View style={styles.more}><DeviceOptionsButton name={machine.name} onPress={onMenu} /></View>
  </View>;
}

function InUse() {
  const { palette } = useTheme();
  return <View style={styles.inUse}><Check size={15} color={palette.ink} strokeWidth={2.2} /><Text style={[styles.inUseText, { color: palette.ink }]}>In use</Text></View>;
}

function Vital({ label, percent }: { label: string; percent: number }) {
  return <View style={styles.vital}><MeterRow label={label} value={`${Math.round(percent)}%`} percent={percent} pressure={percent >= 80 ? "warning" : "plain"} /></View>;
}

/** How many machines this phone reaches and the limit that ends first, as the two figures the page opens with. */
export function MachinesHeadline({ connected, total, limit, onUsage }: { connected: number; total: number; limit: TightestLimit | null; onUsage(): void }) {
  const { palette } = useTheme();
  const large = useLargeText();
  const many = total > 1;
  if (!connected && !limit) return null;
  return <View testID="machines-headline" style={[styles.headline, large && styles.stacked]}>
    {connected ? <Figure figure={String(connected)} rest={many ? `of ${total}` : undefined} caption={many ? "machines connected" : "machine connected"} /> : null}
    {limit ? <Pressable testID="machines-usage" accessibilityRole="button" accessibilityLabel={`Usage: ${limit.left}% left, ${limit.agentName}, ${limit.name}`} onPress={onUsage} style={({ pressed }) => [styles.figureBox, pressed && styles.pressed]}>
      <Figure figure={`${limit.left}%`} rest="left" caption={`${limit.agentName}, ${limit.name}`} after={<ChevronRight size={15} color={palette.muted} />} />
    </Pressable> : null}
  </View>;
}

function Figure({ figure, rest, caption, after }: { figure: string; rest?: string; caption: string; after?: ReactNode }) {
  const { palette } = useTheme();
  return <View style={styles.figureBox}>
    <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} maxFontSizeMultiplier={FIGURE_MAX_SCALE} style={[styles.figure, { color: palette.ink }]}>{figure}{rest ? <Text style={{ color: palette.faint }}>{` ${rest}`}</Text> : null}</Text>
    <View style={styles.caption}><Text style={[styles.captionText, { color: palette.muted }]}>{caption}</Text>{after}</View>
  </View>;
}

const styles = StyleSheet.create({
  tile: { borderRadius: 20, borderWidth: 1.5, overflow: "hidden" },
  body: { padding: 14.5 },
  head: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 40, paddingRight: 34 },
  who: { flex: 1, minWidth: 0 },
  name: { ...typography.heading },
  line: { flexDirection: "row", alignItems: "center", gap: 6 },
  state: { ...typography.dense, flexShrink: 1 },
  inUse: { flexDirection: "row", alignItems: "center", gap: 4 },
  inUseText: { ...typography.dense, fontWeight: "600" },
  more: { position: "absolute", top: 16, right: 6 },
  vitals: { flexDirection: "row", gap: 20, marginTop: 14 },
  stacked: { flexDirection: "column" },
  vital: { flex: 1 },
  headline: { flexDirection: "row", gap: 16, paddingHorizontal: 4, paddingTop: 10, paddingBottom: 14 },
  figureBox: { flex: 1, minWidth: 0 },
  figure: { ...typography.figure },
  caption: { flexDirection: "row", alignItems: "center", gap: 3, marginTop: 4 },
  captionText: { ...typography.body, flexShrink: 1 },
  pressed: { opacity: 0.65 },
});
const FIGURE_MAX_SCALE = maxScaleFor(styles.figure.fontSize, 56);
