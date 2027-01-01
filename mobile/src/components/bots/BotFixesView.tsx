import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Alert, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { Ellipsis, ExternalLink, X } from "lucide-react-native";
import { isExternalChatUrl } from "@terminalx/portable/textLinks";
import { ago } from "@mobile/data/bots";
import {
  botFixStateDisplay,
  partitionBotFixes,
  type BotFix,
} from "@mobile/data/bot-fixes";
import { MenuSheet, StateWord, type MenuGroup } from "@mobile/ui/page";
import { Button, Card, EmptyState, SectionTitle } from "@mobile/ui/primitives";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

function openSafePullRequestUrl(url: string) {
  const href = url.trim();
  if (!isExternalChatUrl(href) || !/^https?:\/\//i.test(href)) {
    Alert.alert("Unsupported link", "This pull request link cannot be opened safely.");
    return;
  }
  Alert.alert("Open pull request", href, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Open",
      onPress: () => {
        void Linking.openURL(href).catch((cause: unknown) => {
          Alert.alert("Could not open link", cause instanceof Error ? cause.message : "Try again.");
        });
      },
    },
  ]);
}

export type BotFixActionResult = { ok: true } | { ok: false; message: string };

export interface BotFixesViewProps {
  fixes: readonly BotFix[];
  appliedCount?: number;
  now?: number;
  canDrive: boolean;
  connected: boolean;
  /** Suppresses the standalone EmptyState when embedded inside another panel (e.g. Inspector Work). */
  embedded?: boolean;
  onDismiss?(fix: BotFix): Promise<BotFixActionResult> | BotFixActionResult | void;
  onOpenPullRequest?(fix: BotFix): void;
}

/**
 * Mobile companion Fixes view matching Desktop Screens 01 & 07 (`docs/DESIGN.md`):
 * 1. `Needs you` single promoted item with `Dismiss` (filled) and `Open pull request` (solid).
 * 2. `Suggested` rows with plain `StateWord` (`In review` / `Ready to review`) and row actions tucked under `…`.
 * 3. `Applied` count shown quietly only when non-zero.
 */
export function BotFixesView({
  fixes,
  appliedCount: explicitAppliedCount,
  now = Date.now(),
  canDrive,
  connected,
  embedded = false,
  onDismiss,
  onOpenPullRequest,
}: BotFixesViewProps) {
  const { palette } = useTheme();
  const [dismissedIds, setDismissedIds] = useState<Record<string, true>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuFix, setMenuFix] = useState<BotFix | null>(null);

  const visibleFixes = fixes.filter((fix) => !dismissedIds[fix.id]);
  const { needsYou, moreNeedsYou, suggested, appliedCount } = partitionBotFixes(
    visibleFixes,
    explicitAppliedCount,
  );
  const suggestedRows = [...moreNeedsYou, ...suggested];

  const isEmpty = !needsYou && suggestedRows.length === 0 && appliedCount === 0;
  if (isEmpty) {
    if (embedded) return null;
    return (
      <EmptyState
        title="No fixes yet"
        detail="Fixes your bots propose and open pull requests for show here."
      />
    );
  }

  const openPr = (fix: BotFix) => {
    if (onOpenPullRequest) {
      onOpenPullRequest(fix);
      return;
    }
    if (fix.prUrl) {
      openSafePullRequestUrl(fix.prUrl);
    }
  };

  const handleDismiss = async (fix: BotFix) => {
    if (!onDismiss || !canDrive || !connected || busyId !== null) return;
    setError(null);
    setBusyId(fix.id);
    try {
      const res = await onDismiss(fix);
      if (res && !res.ok) {
        setError(res.message);
        return;
      }
      setDismissedIds((prev) => ({ ...prev, [fix.id]: true }));
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not dismiss this fix. Try again.");
    } finally {
      setBusyId(null);
    }
  };

  const warningBorder = paletteTint(palette.warning, "66") ?? palette.border;

  const menuGroups: MenuGroup[] = menuFix
    ? [
        {
          id: "fix-actions",
          items: [
            menuFix.prUrl || onOpenPullRequest
              ? {
                  id: "open-pr",
                  testID: "bot-fix-menu-open-pr",
                  label: "Open pull request",
                  icon: (color) => <ExternalLink size={17} color={color} strokeWidth={1.9} />,
                  onPress: () => openPr(menuFix),
                }
              : false,
            canDrive && onDismiss
              ? {
                  id: "dismiss",
                  testID: "bot-fix-menu-dismiss",
                  label: "Dismiss",
                  disabled: !connected || busyId !== null,
                  icon: (color) => <X size={17} color={color} strokeWidth={1.9} />,
                  onPress: () => void handleDismiss(menuFix),
                }
              : false,
          ],
        },
      ]
    : [];

  return (
    <View testID="bot-fixes-view" style={styles.root}>
      {needsYou ? (
        <View testID="bot-fixes-needs-you" style={styles.section}>
          <Card style={[styles.needsYouCard, { borderColor: warningBorder }]}>
            <View style={styles.needsYouHeader}>
              <StateWord tone="attention" testID="bot-fixes-needs-you-state">
                Needs you
              </StateWord>
              {needsYou.updatedAt ? (
                <Text style={[styles.time, { color: palette.faint }]}>
                  {ago(needsYou.updatedAt, now)}
                </Text>
              ) : null}
            </View>

            <Text style={[styles.needsYouTitle, { color: palette.ink }]}>{needsYou.title}</Text>

            {needsYou.summary || needsYou.botName || needsYou.prNumber ? (
              <Text numberOfLines={2} style={[styles.needsYouMeta, { color: palette.muted }]}>
                {[
                  needsYou.summary,
                  needsYou.botName,
                  needsYou.prNumber ? `PR #${needsYou.prNumber}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}

            {(canDrive && onDismiss) || needsYou.prUrl || onOpenPullRequest ? (
              <View style={styles.needsYouActions}>
                {canDrive && onDismiss ? (
                  <Button
                    testID={`bot-fix-dismiss-${needsYou.id}`}
                    label="Dismiss"
                    kind="secondary"
                    size="small"
                    busy={busyId === needsYou.id}
                    disabled={!connected || (busyId !== null && busyId !== needsYou.id)}
                    onPress={() => void handleDismiss(needsYou)}
                    style={styles.actionBtn}
                  />
                ) : null}
                {needsYou.prUrl || onOpenPullRequest ? (
                  <Button
                    testID={`bot-fix-open-pr-${needsYou.id}`}
                    label="Open pull request"
                    kind="primary"
                    size="small"
                    disabled={busyId === needsYou.id}
                    onPress={() => openPr(needsYou)}
                    style={styles.actionBtn}
                  />
                ) : null}
              </View>
            ) : null}
          </Card>
        </View>
      ) : null}

      {error ? (
        <Text
          testID="bot-fixes-error"
          accessibilityLiveRegion="polite"
          style={[styles.errorText, { color: palette.danger }]}
        >
          {error}
        </Text>
      ) : null}

      {suggestedRows.length > 0 ? (
        <View testID="bot-fixes-suggested" style={styles.section}>
          <SectionTitle>Suggested</SectionTitle>
          <Card>
            {suggestedRows.map((fix, index) => {
              const display = botFixStateDisplay(fix.state);
              const when = ago(fix.updatedAt, now);
              const canOpen = Boolean(fix.prUrl || onOpenPullRequest);
              const hasMenu = Boolean((canDrive && onDismiss) || canOpen);
              const subtitle = [
                fix.summary,
                fix.botName,
                fix.repo,
                fix.prNumber ? `PR #${fix.prNumber}` : null,
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <View
                  key={fix.id}
                  testID={`bot-fix-row-${fix.id}`}
                  style={[
                    styles.rowWrap,
                    index > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: palette.border,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${fix.title}, ${display.label}`}
                    disabled={!canOpen}
                    onPress={() => openPr(fix)}
                    style={({ pressed }) => [
                      styles.rowMain,
                      pressed && canOpen && { backgroundColor: palette.selected },
                    ]}
                  >
                    <View style={styles.rowBody}>
                      <Text numberOfLines={2} style={[styles.rowTitle, { color: palette.ink }]}>
                        {fix.title}
                      </Text>
                      {subtitle ? (
                        <Text numberOfLines={1} style={[styles.rowNote, { color: palette.muted }]}>
                          {subtitle}
                        </Text>
                      ) : null}
                      <View style={styles.rowStateLine}>
                        <StateWord
                          tone={display.tone}
                          size={12}
                          testID={`bot-fix-state-${fix.id}`}
                        >
                          {display.label}
                        </StateWord>
                        {when ? (
                          <Text style={[styles.time, { color: palette.faint }]}>{when}</Text>
                        ) : null}
                      </View>
                    </View>
                  </Pressable>

                  {hasMenu ? (
                    <Pressable
                      testID={`bot-fix-row-menu-${fix.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Actions for ${fix.title}`}
                      hitSlop={8}
                      onPress={() => setMenuFix(fix)}
                      style={({ pressed }) => [
                        styles.rowMenuBtn,
                        pressed && { backgroundColor: palette.selected },
                      ]}
                    >
                      <Ellipsis size={18} color={palette.muted} strokeWidth={1.9} />
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </Card>
        </View>
      ) : null}

      {appliedCount > 0 ? (
        <View testID="bot-fixes-applied" style={styles.appliedRow}>
          <Text style={[styles.appliedLabel, { color: palette.muted }]}>Applied</Text>
          <Text style={[styles.appliedCount, { color: palette.faint }]}>{appliedCount}</Text>
        </View>
      ) : null}

      <MenuSheet
        testID="bot-fix-menu-sheet"
        visible={menuFix !== null}
        title={menuFix?.title ?? "Fix"}
        groups={menuGroups}
        onClose={() => setMenuFix(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 12 },
  section: { gap: 8 },
  needsYouCard: { padding: 14, gap: 8 },
  needsYouHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  needsYouTitle: { ...typography.body, fontWeight: "600" },
  needsYouMeta: { ...typography.support },
  needsYouActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 4,
  },
  actionBtn: { flexShrink: 1 },
  rowWrap: {
    flexDirection: "row",
    alignItems: "center",
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  rowBody: { gap: 3, minWidth: 0 },
  rowTitle: { ...typography.body, fontWeight: "500" },
  rowNote: { ...typography.support },
  rowStateLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    marginTop: 2,
  },
  rowMenuBtn: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 6,
  },
  time: { ...typography.support, fontVariant: ["tabular-nums"] },
  appliedRow: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: 8,
    paddingHorizontal: 4,
    paddingTop: 4,
  },
  appliedLabel: { ...typography.body, fontWeight: "500" },
  appliedCount: { ...typography.support, fontVariant: ["tabular-nums"] },
  errorText: { ...typography.body, paddingHorizontal: 4 },
});
