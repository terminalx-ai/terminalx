import { typography } from "@mobile/ui/typography";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View, type PressableProps, type ScrollViewProps, type ViewProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LargeTitle } from "./glass";
import { useInTabs, useTabBarInset } from "./tab-bar-inset";
import { HEADING_MAX_POINTS, HEADING_SENTENCE_MAX_POINTS, maxScaleFor } from "./text-size";
import { TopBar, useTopBar } from "./top-bar";
import { useTheme } from "./theme";
import { useReduceMotion } from "./Spinner";

/**
 * A scrolling page; `title` is a tab's own large title, as tabs draw no header.
 * `titleActions` sit at the end of the large title (#987: Machines' one + to add a machine).
 * `aboveTitle` is drawn in the page before the large title (PRO-578: the logo of the signed-out Machines tab).
 * In a tab the page has its own top bar (#984): content scrolls under it and is
 * never drawn over the status bar. Elsewhere the stack's header sits on top.
 */
export function Screen({ children, contentContainerStyle, title, titleActions, aboveTitle, refreshControl, maxWidth, ...props }: ScrollViewProps & { title?: string; titleActions?: ReactNode; aboveTitle?: ReactNode; maxWidth?: number }) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  // In a tab on iOS, the bar floats over the foot of the page: the last of it scrolls clear.
  const inTabs = useInTabs();
  const bar = useTabBarInset();
  const top = useTopBar();
  const style = { backgroundColor: palette.page };
  const constrained = maxWidth ? { maxWidth, width: "100%" as const, alignSelf: "center" as const } : null;
  const bottomInset = Math.max(insets.bottom, bar);
  const content = [styles.screen, constrained, { paddingBottom: bottomInset + 24 }, contentContainerStyle];
  if (!inTabs) return <ScrollView automaticallyAdjustContentInsets contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" style={style} contentContainerStyle={content} refreshControl={refreshControl} {...props}>{aboveTitle}{title ? <LargeTitle title={title}>{titleActions}</LargeTitle> : null}{children}</ScrollView>;
  const { contentInset, contentOffset, scrollIndicatorInsets, paddingTop } = top.insets;
  // Where the content is padded rather than inset, the pull-to-refresh spinner is moved below the bar.
  const refresh = refreshControl && paddingTop ? cloneElement(refreshControl as ReactElement<{ progressViewOffset?: number }>, { progressViewOffset: paddingTop }) : refreshControl;
  return <View style={[styles.page, style]}>
    <ScrollView refreshControl={refresh} automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never" contentInset={contentInset} contentOffset={contentOffset} scrollIndicatorInsets={scrollIndicatorInsets} onScroll={top.onScroll} scrollEventThrottle={16} keyboardShouldPersistTaps="handled" style={style} contentContainerStyle={[content, paddingTop ? { paddingTop: paddingTop + styles.screen.paddingTop } : null]} {...props}>{aboveTitle}{title ? <LargeTitle title={title} onLayout={top.onTitleLayout}>{titleActions}</LargeTitle> : null}{children}</ScrollView>
    <TopBar title={title} shown={top.shown} />
  </View>;
}

export function Card({ style, ...props }: ViewProps) {
  const { palette } = useTheme();
  return <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }, style]} {...props} />;
}

/**
 * One button, five looks, by how much it matters here (docs/DESIGN.md): `primary` is the one solid button of a
 * screen, `secondary` the quiet filled one, `plain` has no material until it is pressed, `link` sits in a line of
 * text, and `danger` warns. A press gives by 3%, in the same frame. `busy` shows the wait in place of the label,
 * and the button keeps its width.
 */
export function Button({ label, kind = "primary", size = "regular", icon, busy, disabled, style, ...props }: PressableProps & { label: string; kind?: "primary" | "secondary" | "plain" | "link" | "danger"; /** `small` sits in a row or a bar beside text; its touch target is still 44. */ size?: "regular" | "small"; /** Drawn before the label, in its colour. */ icon?: (color: string) => ReactNode; busy?: boolean }) {
  const { palette } = useTheme();
  const reduceMotion = useReduceMotion();
  const material = kind === "primary" ? palette.accent : kind === "danger" ? `${palette.danger}24` : kind === "secondary" ? palette.raised : "transparent";
  const color = kind === "primary" ? palette.accentInk : kind === "danger" ? palette.danger : kind === "link" ? palette.link : palette.ink;
  const small = size === "small";
  const words = <Text style={[styles.buttonText, small && styles.smallText, { color }]}>{label}</Text>;
  const face = icon ? <View style={styles.buttonRow}>{icon(color)}{words}</View> : words;
  return <Pressable accessibilityRole="button" accessibilityState={busy ? { busy: true, disabled: true } : undefined} disabled={disabled || busy} hitSlop={small ? 4 : undefined}
    style={({ pressed }) => [styles.button, small && styles.smallButton, kind === "link" && styles.linkButton, { backgroundColor: pressed && (kind === "secondary" || kind === "plain") ? palette.selected : material, opacity: disabled && !busy ? 0.42 : 1, transform: [{ scale: pressed && !reduceMotion ? 0.97 : 1 }] }, style as object]} {...props}>
    {busy ? <View><View style={styles.waiting}>{face}</View><View style={styles.spin}><ActivityIndicator size="small" color={color} /></View></View> : face}
  </Pressable>;
}

/** A screen with nothing to show yet, as 22.06 draws one: a quiet icon, a title, and a line on why. */
export function EmptyState({ title, detail, busy, icon, action }: { title: string; detail: string; busy?: boolean; /** Drawn above the title, in the faint colour. */ icon?: (color: string) => ReactNode; /** The first step out of it. */ action?: ReactNode }) {
  const { palette } = useTheme();
  const mark = busy ? <ActivityIndicator color={palette.accent} /> : icon ? icon(palette.faint) : null;
  return <View style={styles.empty}>{mark ? <View style={styles.emptyMark}>{mark}</View> : null}<Text maxFontSizeMultiplier={EMPTY_TITLE_MAX_SCALE} style={[styles.emptyTitle, { color: palette.ink }]}>{title}</Text><Text maxFontSizeMultiplier={EMPTY_DETAIL_MAX_SCALE} style={[styles.emptyDetail, { color: palette.muted }]}>{detail}</Text>{action ? <View style={styles.emptyAction}>{action}</View> : null}</View>;
}

/** What a part of a page is, in sentence case, as the desktop's `Section` heads one. */
export function SectionTitle({ children }: { children: string }) {
  const { palette } = useTheme();
  return <Text accessibilityRole="header" style={[styles.sectionTitle, { color: palette.ink }]}>{children}</Text>;
}

export function StatusDot({ color }: { color: string }) { return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />; }

/** Centers unsplit hero/onboarding/form content to a comfortable reading column on tablets and foldables. */
export function CenteredReadingColumn({ children, maxWidth = 520, style, ...props }: ViewProps & { maxWidth?: number }) {
  return <View style={[{ width: "100%", maxWidth, alignSelf: "center" }, style]} {...props}>{children}</View>;
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  screen: { paddingHorizontal: 16, paddingTop: 12, gap: 10 },
  card: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  // The padding is what a label taller than the button grows it by (PRO-563): at the default size 48 still holds it.
  button: { minHeight: 48, paddingHorizontal: 18, paddingVertical: 11, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  buttonText: { flexShrink: 1, fontSize: 16, fontWeight: "600", textAlign: "center" },
  buttonRow: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" },
  smallButton: { minHeight: 36, paddingHorizontal: 13, paddingVertical: 7, borderRadius: 10 },
  linkButton: { paddingHorizontal: 4 },
  waiting: { opacity: 0 },
  spin: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center" },
  smallText: { ...typography.body },
  empty: { paddingHorizontal: 32, paddingVertical: 56, alignItems: "center", gap: 6 },
  emptyMark: { marginBottom: 6 },
  emptyAction: { marginTop: 14, alignSelf: "stretch", alignItems: "center", gap: 8 },
  emptyTitle: { fontSize: 17, fontWeight: "600", textAlign: "center" },
  emptyDetail: { ...typography.support, textAlign: "center" },
  sectionTitle: { ...typography.body, fontWeight: "600", marginLeft: 4, marginTop: 12 },
});

// An empty state's title and line stop growing where the signed-out tabs' do (PRO-601): at the largest
// text sizes they filled the page, and the button under them (Sessions' Open Machines) went under the tab bar.
const EMPTY_TITLE_MAX_SCALE = maxScaleFor(styles.emptyTitle.fontSize, HEADING_MAX_POINTS);
const EMPTY_DETAIL_MAX_SCALE = maxScaleFor(styles.emptyDetail.fontSize, HEADING_SENTENCE_MAX_POINTS);
