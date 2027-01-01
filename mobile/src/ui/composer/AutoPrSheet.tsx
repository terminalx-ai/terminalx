import { typography } from "@mobile/ui/typography";
import { Modal, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Eye, GitBranch, GitMerge, GitPullRequestCreate, X, type LucideIcon } from "lucide-react-native";
import type { AutoPrChoice, AutoPrView } from "@mobile/data/host-api";
import { autoPrPromise } from "@terminalx/portable/pipelineSummary";
import { useTheme } from "@mobile/ui/theme";
import { switchColors } from "@mobile/ui/switch-colors";

/** Whether the mode is at work here, for the button's colour and its name to assistive technology. */
export const autoPrActive = (view: AutoPrView | null): boolean => !!view && view.on && !view.unavailable;

export function autoPrLabel(view: AutoPrView): string {
  return `Auto PR: ${view.unavailable ? "not available here" : view.on ? "on" : "off"}`;
}

/** 44 pt tall round its 30; beside the permission mark it leaves the gap between them to the mark, alone it is wider than it looks. */
const CHIP_SLOP = { named: { top: 7, bottom: 7, left: 0, right: 12 }, mark: { top: 7, bottom: 7, left: 10, right: 9 } };

/** The chat box's button for the sheet: in the accent while the mode is on, and a mark alone where the line is full. */
export function AutoPrChip({ view, named, dimmed = false, onPress }: { view: AutoPrView; named: boolean; dimmed?: boolean; onPress(): void }) {
  const { palette } = useTheme();
  const on = autoPrActive(view);
  return (
    <Pressable testID="composer-auto-pr" accessibilityRole="button" accessibilityLabel={autoPrLabel(view)} hitSlop={CHIP_SLOP[named ? "named" : "mark"]} onPress={onPress} style={[styles.chip, dimmed && styles.dimmed]}>
      <GitPullRequestCreate size={17} color={on ? palette.accent : palette.muted} />
      {named ? <Text style={[styles.chipName, { color: on ? palette.ink : palette.muted }]}>Auto PR</Text> : null}
    </Pressable>
  );
}

function Step({ icon: Icon, label, about, on, always, locked, disabled, onChange }: {
  icon: LucideIcon; label: string; about: string; on: boolean; always?: boolean; locked?: string; disabled: boolean; onChange?(on: boolean): void;
}) {
  const { palette } = useTheme();
  return (
    <View style={styles.row}>
      <Icon size={18} color={on ? palette.accent : palette.muted} style={styles.icon} />
      <View style={styles.words}>
        <Text style={[styles.label, { color: on ? palette.ink : palette.muted }]}>{label}</Text>
        <Text style={[styles.about, { color: palette.muted }]}>{locked ?? about}</Text>
      </View>
      {always
        ? <Text style={[styles.about, { color: palette.muted }]}>{on ? "Always" : "Off"}</Text>
        : <Switch accessibilityLabel={label} value={on} disabled={disabled || !!locked} onValueChange={onChange} {...switchColors(palette, on)} />}
    </View>
  );
}

/** How the computer begins the note of a run that stopped because its folder is on another repository's code (`RUN_STOPPED` in outside_code.rs). */
const STOPPED_FOR_OUTSIDE_CODE = "Autopilot stopped because this folder is on code from ";

/** The chat box's Auto PR sheet: the mode, and the four things it does, as the Mac's menu has them. */
export function AutoPrSheet({ visible, view, busy = false, error = null, canChange, from = "nextMessage", onChange, onClose }: {
  visible: boolean; view: AutoPrView | null; busy?: boolean; error?: string | null; canChange: boolean; from?: "nextMessage" | "firstCommit"; onChange(set: AutoPrChoice): void; onClose(): void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!visible || !view) return null;
  const { unavailable } = view;
  const on = autoPrActive(view);
  const fixed = busy || !canChange;
  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close" style={styles.backdrop} onPress={onClose} />
      <View accessibilityViewIsModal testID="auto-pr-sheet" style={[styles.sheet, { backgroundColor: palette.card, borderColor: palette.border, paddingBottom: Math.max(insets.bottom, 16) + 8 }]}>
        <View style={[styles.row, styles.head]}>
          <View style={styles.words}>
            <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>Auto PR</Text>
            <Text style={[styles.about, { color: palette.muted }]}>
              {unavailable ?? (view.on ? view.note ?? autoPrPromise(view.autoMerge && !view.mergeLocked, from) : ((!view.running || view.note?.startsWith(STOPPED_FOR_OUTSIDE_CODE)) && view.note) || "Off. The agent works, and the pull request is yours to open.")}
            </Text>
          </View>
          <Switch accessibilityLabel="Auto PR" value={on} disabled={fixed || !!unavailable} onValueChange={(next) => onChange({ on: next })} {...switchColors(palette, on)} />
          <Pressable accessibilityRole="button" accessibilityLabel="Done" hitSlop={10} onPress={onClose}><X size={20} color={palette.muted} /></Pressable>
        </View>
        {error ? <Text accessibilityRole="alert" style={[styles.about, { color: palette.danger }]}>{error}</Text> : null}
        {unavailable ? null : <ScrollView style={styles.steps} contentContainerStyle={styles.stepsContent}>
          <View style={[styles.line, { backgroundColor: palette.border }]} />
          <Step icon={GitPullRequestCreate} label="Create pull request" about="Opens it when the work is committed" on={on} always disabled={fixed} />
          <Step icon={Eye} label="Review pull request" about="A separate agent reviews, and findings get fixed" on={on} always disabled={fixed} />
          <Step icon={GitBranch} label="Resolve conflicts" about="Merges the base branch in when it conflicts" on={on && view.resolveConflicts} disabled={fixed || !on} onChange={(resolveConflicts) => onChange({ resolveConflicts })} />
          <Step icon={GitMerge} label="Merge pull request" about="Once it is reviewed and its checks pass" on={on && view.autoMerge} locked={view.mergeLocked} disabled={fixed || !on} onChange={(autoMerge) => onChange({ autoMerge })} />
        </ScrollView>}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  dimmed: { opacity: 0.45 },
  chip: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, paddingHorizontal: 4 },
  chipName: { ...typography.body },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.35)" },
  sheet: { maxHeight: "88%", borderTopLeftRadius: 18, borderTopRightRadius: 18, borderWidth: StyleSheet.hairlineWidth, borderBottomWidth: 0, paddingHorizontal: 20, paddingTop: 18, gap: 14 },
  // At the largest text sizes the steps are taller than the screen.
  steps: { flexGrow: 0, flexShrink: 1 },
  stepsContent: { gap: 14 },
  row: { flexDirection: "row", alignItems: "center", gap: 14 },
  head: { alignItems: "flex-start" },
  icon: { alignSelf: "flex-start", marginTop: 1 },
  words: { flex: 1, gap: 2 },
  title: { fontSize: 17, fontWeight: "600" },
  label: { ...typography.body },
  about: { ...typography.body },
  line: { height: StyleSheet.hairlineWidth },
});
