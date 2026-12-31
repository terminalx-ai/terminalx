/**
 * PRO-634: Merge PR & Autopilot Sheet (Superdesign 34.03c).
 *
 * Allows Drivers to pick Merge / Squash / Rebase strategy, toggle Merge
 * Autopilot (`pr.setAutopilot`), and confirm merging (`pr.merge`).
 */
import { typography } from "@mobile/ui/typography";
import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertTriangle, Check, GitMerge, X, Zap } from "lucide-react-native";
import type { PrMergeStrategy, PullRequest } from "../../data/phase2-types";
import type { PrSyncController } from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

const STRATEGY_OPTIONS: ReadonlyArray<{
  id: PrMergeStrategy;
  label: string;
  description: string;
  confirmLabel: string;
}> = [
  {
    id: "squash",
    label: "Squash and merge",
    description: "Combine branch commits into a single commit on the base branch.",
    confirmLabel: "Confirm squash & merge",
  },
  {
    id: "merge",
    label: "Create a merge commit",
    description: "Keep all commits from this branch and add a merge commit.",
    confirmLabel: "Confirm merge commit",
  },
  {
    id: "rebase",
    label: "Rebase and merge",
    description: "Replay commits linearly onto the base branch without a merge commit.",
    confirmLabel: "Confirm rebase & merge",
  },
];

export interface MergePrSheetProps {
  visible: boolean;
  pr: PullRequest | null;
  prSync: PrSyncController;
  onMerged?: () => void;
  onClose: () => void;
}

/**
 * What is merged is what the sheet shows: this pull request at this commit, onto this branch, by the chosen method.
 * The pull request is read again behind it, also by switching on Autopilot here. What a new read changes is said in
 * words, and nothing is merged until the person has agreed to it.
 */
export function MergePrSheet({ visible, pr, prSync, onMerged, onClose }: MergePrSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [strategy, setStrategy] = useState<PrMergeStrategy>("squash");
  const [autopilot, setAutopilot] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);
  /** The pull request as the person sees it here, until they ask for the latest. */
  const [asked, setAsked] = useState<PullRequest | null>(null);
  /** How Autopilot was told to merge from here; null when it was switched on elsewhere, which does not say. */
  const [autopilotVia, setAutopilotVia] = useState<PrMergeStrategy | null>(null);
  // As a ref too: a second tap lands before the first one's render.
  const sending = useRef(false);

  useEffect(() => {
    if (!visible) return setAsked(null);
    if (!pr || asked) return;
    setAsked(pr);
    setAutopilotVia(null);
    const def = pr.mergeMethods?.default?.toLowerCase();
    if (def === "merge" || def === "squash" || def === "rebase") {
      setStrategy(def);
    } else if (pr.mergeMethods?.squash !== false) {
      setStrategy("squash");
    } else if (pr.mergeMethods?.merge !== false) {
      setStrategy("merge");
    } else {
      setStrategy("rebase");
    }
    setLocalError(null);
  }, [visible, pr, asked]);

  // Autopilot is not chosen here and then sent, it is on or off: a new read says which.
  const isOn = Boolean(pr?.autoMergeEnabled);
  useEffect(() => { if (visible) setAutopilot(isOn); }, [visible, isOn]);

  if (!visible || !pr || !asked) return null;

  const changes = pr.url !== asked.url || pr.number !== asked.number
    ? [`This branch now has another pull request, #${pr.number}, into ${pr.base}.`]
    : [
      pr.headSha !== asked.headSha ? `There is a new commit${pr.headSha ? `, ${pr.headSha.slice(0, 7)}` : ""}.` : null,
      pr.base !== asked.base ? `It now merges into ${pr.base}, not ${asked.base}.` : null,
    ].filter((line) => line !== null);

  const isAllowed = (id: PrMergeStrategy): boolean => {
    if (!pr.mergeMethods) return true;
    return pr.mergeMethods[id] !== false;
  };

  const activeStrategy = STRATEGY_OPTIONS.find((s) => s.id === strategy) ?? STRATEGY_OPTIONS[0];

  /** Why what the sheet shows cannot be merged as it stands; it holds for Autopilot too, which merges later. */
  const notNow = !asked.headSha
    ? "Your computer did not say which commit this is, so it cannot be merged from here. Close this and refresh."
    : !isAllowed(strategy)
      ? `The repository does not allow “${activeStrategy.label}”. Choose another way to merge.`
      : null;
  const held = changes.length > 0 || notNow !== null;
  const blocked = prSync.busy || held || pr.isDraft || pr.state !== "OPEN";

  /** One request at a time, however often it is pressed. */
  const send = async (work: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setLocalError(null);
    try { await work(); } finally { sending.current = false; }
  };

  const handleToggleAutopilot = () => send(async () => {
    const next = !autopilot;
    // Switching it off is always possible; switching it on agrees to a merge.
    if (next && held) return;
    const res = await prSync.setAutopilot(asked.number, next, { method: strategy, url: asked.url });
    if (res.ok) {
      setAutopilot(res.value.enabled);
      setAutopilotVia(res.value.enabled ? strategy : null);
    } else {
      setLocalError(res.message);
    }
  });

  const handleConfirmMerge = () => send(async () => {
    if (blocked) return;
    const res = await prSync.mergePr(asked.number, strategy, {
      url: asked.url,
      headSha: asked.headSha,
    });
    if (res.ok) {
      onMerged?.();
      onClose();
    } else {
      setLocalError(res.message);
    }
  });

  const errorMessage = localError ?? prSync.error;

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View
        style={[
          styles.container,
          { backgroundColor: palette.page, paddingTop: insets.top + 8, paddingBottom: insets.bottom },
        ]}
      >
        <View style={[styles.header, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
          <View style={styles.headerMeta}>
            <Text style={[styles.title, { color: palette.ink }]}>Merge pull request #{asked.number}</Text>
            <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
              {asked.base} ← {asked.head}
            </Text>
            {asked.headSha ? (
              <Text testID="merge-head-pin" style={[styles.subtitle, { color: palette.muted }]}>
                Merges the branch as of {asked.headSha.slice(0, 7)}. If someone pushes first, nothing is merged.
              </Text>
            ) : null}
          </View>
          <Pressable hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel="Close merge PR sheet"
            onPress={onClose}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.content} style={styles.body}>
          {changes.length ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.warningCard,
                { backgroundColor: tint(palette.warning, "20"), borderColor: tint(palette.warning, "58") },
              ]}
            >
              <AlertTriangle size={15} color={palette.warning} />
              <Text style={[styles.warningText, { color: palette.ink }]}>
                {changes.join(" ")} Nothing is merged until you agree to it.
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Use the latest" hitSlop={12} onPress={() => setAsked(pr)}>
                <Text style={[styles.strategyTitle, { color: palette.link }]}>Use the latest</Text>
              </Pressable>
            </View>
          ) : null}

          {!changes.length && notNow ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.warningCard,
                { backgroundColor: tint(palette.warning, "20"), borderColor: tint(palette.warning, "58") },
              ]}
            >
              <AlertTriangle size={15} color={palette.warning} />
              <Text style={[styles.warningText, { color: palette.ink }]}>{notNow}</Text>
            </View>
          ) : null}

          {pr.mergeBlockedBy ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.warningCard,
                { backgroundColor: tint(palette.warning, "20"), borderColor: tint(palette.warning, "58") },
              ]}
            >
              <AlertTriangle size={15} color={palette.warning} />
              <Text style={[styles.warningText, { color: palette.ink }]}>
                Merge blocked: {pr.mergeBlockedBy}
              </Text>
            </View>
          ) : null}

          {errorMessage ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.warningCard,
                { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "58") },
              ]}
            >
              <Text style={[styles.errorText, { color: palette.danger }]}>{errorMessage}</Text>
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={[styles.eyebrow, { color: palette.muted }]}>Merge strategy</Text>
            {STRATEGY_OPTIONS.map((opt) => {
              const allowed = isAllowed(opt.id);
              const selected = strategy === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="radio"
                  accessibilityLabel={opt.label}
                  accessibilityState={{ selected, disabled: !allowed }}
                  disabled={!allowed}
                  onPress={() => setStrategy(opt.id)}
                  style={[
                    styles.strategyCard,
                    {
                      backgroundColor: selected ? palette.selected : palette.card,
                      borderColor: selected ? palette.accent : palette.border,
                      opacity: allowed ? 1 : 0.45,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.radioOuter,
                      { borderColor: selected ? palette.accent : palette.faint },
                    ]}
                  >
                    {selected ? <View style={[styles.radioInner, { backgroundColor: palette.accent }]} /> : null}
                  </View>
                  <View style={styles.strategyCopy}>
                    <Text style={[styles.strategyTitle, { color: palette.ink }]}>{opt.label}</Text>
                    <Text style={[styles.strategyDesc, { color: palette.muted }]}>{opt.description}</Text>
                  </View>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.autopilotCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <View style={styles.autopilotLeft}>
              <View style={[styles.autopilotIcon, { backgroundColor: tint(palette.accent, "24") }]}>
                <Zap size={14} color={palette.accent} />
              </View>
              <View style={styles.strategyCopy}>
                <Text style={[styles.strategyTitle, { color: palette.ink }]}>Merge with Autopilot</Text>
                <Text style={[styles.strategyDesc, { color: palette.muted }]}>
                  {autopilot
                    ? `On: merges${autopilotVia ? ` via ${autopilotVia}` : ""} once required checks and reviews turn green.`
                    : `Merges via ${strategy} once required checks and reviews turn green, right away if they are now. Commits pushed until then are merged too.`}
                </Text>
              </View>
            </View>
            <Pressable hitSlop={8}
              accessibilityRole="switch"
              accessibilityLabel="Toggle merge Autopilot"
              accessibilityState={{ checked: autopilot }}
              disabled={prSync.busy || (held && !autopilot)}
              onPress={() => void handleToggleAutopilot()}
              style={[
                styles.switchTrack,
                {
                  backgroundColor: autopilot ? palette.accent : palette.raised,
                  borderColor: autopilot ? palette.accent : palette.border,
                },
              ]}
            >
              <View
                style={[
                  styles.switchThumb,
                  {
                    backgroundColor: autopilot ? palette.accentInk : palette.muted,
                    alignSelf: autopilot ? "flex-end" : "flex-start",
                  },
                ]}
              >
                {autopilot ? <Check size={11} color={palette.accent} /> : null}
              </View>
            </Pressable>
          </View>
        </ScrollView>

        <View style={[styles.footer, { backgroundColor: palette.card, borderTopColor: palette.border }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel merge"
            onPress={onClose}
            style={[styles.cancelBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <Text style={[styles.cancelText, { color: palette.ink }]}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={activeStrategy.confirmLabel}
            disabled={blocked}
            onPress={() => void handleConfirmMerge()}
            style={[
              styles.confirmBtn,
              {
                backgroundColor: palette.accent,
                opacity: blocked ? 0.5 : 1,
              },
            ]}
          >
            <GitMerge size={16} color={palette.accentInk} />
            <Text style={[styles.confirmText, { color: palette.accentInk }]}>
              {prSync.busy ? "Merging…" : activeStrategy.confirmLabel}
            </Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMeta: { flex: 1, minWidth: 0 },
  title: { fontSize: 16, fontWeight: "600" },
  subtitle: { ...typography.code, fontFamily: MONO_FONT, marginTop: 1 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  warningCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  warningText: { flex: 1, ...typography.body },
  errorText: { flex: 1, ...typography.body, fontWeight: "500" },
  section: { gap: 8 },
  eyebrow: { ...typography.support, fontWeight: "600" },
  strategyCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  radioOuter: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    marginTop: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  radioInner: { width: 8, height: 8, borderRadius: 4 },
  strategyCopy: { flex: 1, minWidth: 0, gap: 2 },
  strategyTitle: { ...typography.body, fontWeight: "600" },
  strategyDesc: { ...typography.support },
  autopilotCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: 13,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  autopilotLeft: { flex: 1, flexDirection: "row", alignItems: "flex-start", gap: 10 },
  autopilotIcon: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  switchTrack: {
    width: 46,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    padding: 2,
    justifyContent: "center",
  },
  switchThumb: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  cancelBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: { ...typography.body, fontWeight: "600" },
  confirmBtn: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  confirmText: { ...typography.body, fontWeight: "600" },
});
