/**
 * PRO-634: ANSI Check Log Modal (Superdesign 34.02).
 *
 * Uses `usePrCheckLog` (`pr.checkLog`) with ANSI SGR rendering, chunked/tailed
 * banner + "Load earlier" / "Load more" pagination, "Failed only" toggle, and
 * one-tap Driver CTA "Ask agent to fix errors".
 */
import { typography } from "@mobile/ui/typography";
import { useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertTriangle, ChevronLeft, RefreshCw, Sparkles, X } from "lucide-react-native";
import type { HostApi } from "../../data/host-api";
import type { PrCheck } from "../../data/phase2-types";
import { usePrCheckLog } from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";
import { classifyCheckState } from "./PrChecksList";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface AnsiSegment {
  text: string;
  color?: string;
  bold?: boolean;
}

const ANSI_COLORS: Record<number, string> = {
  30: "#6b7280",
  31: "#ff7b72",
  32: "#56d364",
  33: "#e3b45e",
  34: "#79c0ff",
  35: "#d2a8ff",
  36: "#76e3ea",
  37: "#e6edf3",
  90: "#8b949e",
  91: "#ffa198",
  92: "#7ee787",
  93: "#f2cc60",
  94: "#a5d6ff",
  95: "#e2c5ff",
  96: "#a5f3fc",
  97: "#ffffff",
};

const ANSI_SGR_RE = /\u001b\[([0-9;]*)m/g;

/** Parses basic ANSI SGR escape sequences into styled text segments. */
export function parseAnsiLine(line: string): AnsiSegment[] {
  if (!line.includes("\u001b[")) {
    return [{ text: line }];
  }
  const segments: AnsiSegment[] = [];
  let lastIndex = 0;
  let color: string | undefined;
  let bold = false;

  for (const match of line.matchAll(ANSI_SGR_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ text: line.slice(lastIndex, idx), color, bold });
    }
    const codes = (match[1] ?? "0")
      .split(";")
      .map((part) => (part === "" ? 0 : Number(part)))
      .filter((n) => Number.isFinite(n));
    for (const code of codes) {
      if (code === 0) {
        color = undefined;
        bold = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 22) {
        bold = false;
      } else if (code === 39) {
        color = undefined;
      } else if (ANSI_COLORS[code]) {
        color = ANSI_COLORS[code];
      }
    }
    lastIndex = idx + match[0].length;
  }

  if (lastIndex < line.length) {
    segments.push({ text: line.slice(lastIndex), color, bold });
  }
  return segments.length > 0 ? segments : [{ text: "" }];
}

export interface CheckLogModalProps {
  visible: boolean;
  hostApi: HostApi | null;
  sessionId: string | null;
  prNumber?: number | null;
  prUrl: string | null;
  check: PrCheck | null;
  canDrive: boolean;
  onAskAgentToFix?: (checkName: string, logExcerpt: string) => Promise<void> | void;
  onClose: () => void;
}

export function CheckLogModal({
  visible,
  hostApi,
  sessionId,
  prNumber,
  prUrl,
  check,
  canDrive,
  onAskAgentToFix,
  onClose,
}: CheckLogModalProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [failedOnly, setFailedOnly] = useState(true);
  const [sending, setSending] = useState(false);
  const [sentNotice, setSentNotice] = useState<string | null>(null);

  const checkLog = usePrCheckLog(hostApi, sessionId, prUrl, {
    checkUrl: check?.url ?? undefined,
    failedOnly,
    stripAnsi: false,
    pageLines: 300,
    enabled: visible && Boolean(check),
  });

  const bucket = check ? classifyCheckState(check.state) : "pending";
  const statusColor =
    bucket === "failed"
      ? palette.danger
      : bucket === "passed"
        ? palette.success
        : bucket === "pending"
          ? palette.warning
          : palette.muted;

  const parsedLines = useMemo(() => checkLog.lines.map((line) => parseAnsiLine(line)), [checkLog.lines]);
  const showChunkBanner =
    checkLog.truncated || checkLog.upstreamTruncated || checkLog.offsetLines > 0 || checkLog.hasMore;

  if (!visible || !check) return null;

  const handleAskFix = async () => {
    if (!onAskAgentToFix) return;
    setSending(true);
    setSentNotice(null);
    try {
      await onAskAgentToFix(check.name, checkLog.text);
      setSentNotice("Sent failing check log to agent.");
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View
        style={[
          styles.container,
          { backgroundColor: palette.page, paddingTop: insets.top + 8, paddingBottom: insets.bottom },
        ]}
      >
        <View style={[styles.header, { borderBottomColor: palette.border }]}>
          <Pressable hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel="Back to PR checks"
            onPress={onClose}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <ChevronLeft size={16} color={palette.ink} />
          </Pressable>
          <View style={styles.headerMeta}>
            <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              {check.name}
            </Text>
            <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
              {prNumber ? `PR #${prNumber} · ` : ""}
              {check.state}
            </Text>
          </View>
          <Pressable hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel="Reload check log"
            onPress={() => void checkLog.reload()}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <RefreshCw size={15} color={palette.ink} />
          </Pressable>
          <Pressable hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel="Close check log"
            onPress={onClose}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>

        <View style={[styles.toolbar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
          <View style={[styles.statusBadge]}>
            <Text style={[styles.statusBadgeText, { color: statusColor }]}>{check.state}</Text>
          </View>
          <View style={styles.toolbarRight}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Failed steps only"
              accessibilityState={{ selected: failedOnly }}
              onPress={() => setFailedOnly((v) => !v)}
              style={[
                styles.filterPill,
                {
                  backgroundColor: failedOnly ? palette.selected : palette.raised,
                  borderColor: failedOnly ? palette.accent : palette.border,
                },
              ]}
            >
              <Text style={[styles.filterText, { color: failedOnly ? palette.ink : palette.muted }]}>
                Failed only
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Jump to tail"
              onPress={() => void checkLog.loadTail(300)}
              style={[styles.filterPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.filterText, { color: palette.ink }]}>Tail</Text>
            </Pressable>
          </View>
        </View>

        {showChunkBanner ? (
          <View
            accessibilityLabel="Chunked log notice"
            style={[
              styles.chunkBanner,
              {
                backgroundColor: tint(palette.warning, "1c"),
                borderBottomColor: tint(palette.warning, "4c") ?? palette.border,
              },
            ]}
          >
            <View style={styles.chunkMeta}>
              <AlertTriangle size={14} color={palette.warning} />
              <Text style={[styles.chunkText, { color: palette.ink }]}>
                Showing lines {checkLog.offsetLines + 1}–{checkLog.offsetLines + checkLog.lines.length} of{" "}
                {checkLog.totalLines}
                {checkLog.upstreamTruncated ? " (tailed by host)" : checkLog.truncated ? " (chunked)" : ""}
              </Text>
            </View>
            {checkLog.hasMore ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Load earlier log lines"
                disabled={checkLog.loadingMore}
                onPress={() => void checkLog.loadMore()}
                style={[styles.loadEarlierBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Text style={[styles.loadEarlierText, { color: palette.accent }]}>
                  {checkLog.loadingMore ? "Loading…" : "Load earlier"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <View style={[styles.logSurface, { backgroundColor: palette.terminal }]}>
          {checkLog.loading ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>Loading CI check log…</Text>
            </View>
          ) : checkLog.error ? (
            <View style={styles.stateBox}>
              <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
                {checkLog.error}
              </Text>
            </View>
          ) : parsedLines.length === 0 ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>No log output returned for this check.</Text>
            </View>
          ) : (
            <ScrollView accessibilityLabel="CI check log output" style={styles.logScroll}>
              <ScrollView horizontal contentContainerStyle={styles.logHorizontalContent}>
                <View style={styles.logLinesWrap}>
                  {parsedLines.map((segments, lineIdx) => (
                    <View key={lineIdx} style={styles.logLine}>
                      <Text style={styles.lineNum}>{checkLog.offsetLines + lineIdx + 1}</Text>
                      <Text selectable style={styles.lineText}>
                        {segments.map((seg, segIdx) => (
                          <Text
                            key={segIdx}
                            style={{
                              color: seg.color ?? "#e6edf3",
                              fontWeight: seg.bold ? "700" : "400",
                            }}
                          >
                            {seg.text}
                          </Text>
                        ))}
                      </Text>
                    </View>
                  ))}
                </View>
              </ScrollView>
            </ScrollView>
          )}
        </View>

        <View style={[styles.footer, { backgroundColor: palette.card, borderTopColor: palette.border }]}>
          {sentNotice ? (
            <Text style={[styles.sentNotice, { color: palette.success }]}>{sentNotice}</Text>
          ) : null}
          {canDrive && onAskAgentToFix ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Ask agent to fix errors"
              disabled={sending}
              onPress={() => void handleAskFix()}
              style={[styles.fixCta, { backgroundColor: palette.accent, opacity: sending ? 0.6 : 1 }]}
            >
              <Sparkles size={16} color={palette.accentInk} />
              <Text style={[styles.fixCtaText, { color: palette.accentInk }]}>
                {sending ? "Sending to agent…" : "Ask agent to fix errors"}
              </Text>
            </Pressable>
          ) : (
            <Text style={[styles.viewerFooter, { color: palette.muted }]}>
              View-only device · Switch to a Driver device to ask the agent to fix CI errors.
            </Text>
          )}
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
    gap: 8,
    paddingHorizontal: 14,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMeta: { flex: 1, minWidth: 0 },
  title: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  subtitle: { ...typography.support, marginTop: 1 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusBadge: {  },
  statusBadgeText: { ...typography.support, fontWeight: "600" },
  toolbarRight: { flexDirection: "row", alignItems: "center", gap: 6 },
  filterPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterText: { ...typography.support, fontWeight: "600" },
  chunkBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  chunkMeta: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  chunkText: { ...typography.support, flex: 1, fontVariant: ["tabular-nums"] },
  loadEarlierBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadEarlierText: { ...typography.support, fontWeight: "600" },
  logSurface: { flex: 1 },
  logScroll: { flex: 1 },
  logHorizontalContent: { minWidth: "100%" },
  logLinesWrap: { paddingVertical: 10, paddingHorizontal: 10, gap: 2 },
  logLine: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  lineNum: {
    width: 36,
    textAlign: "right",
    fontFamily: MONO_FONT,
    fontSize: 12,
    color: "#6b7280",
    fontVariant: ["tabular-nums"],
  },
  lineText: {
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: 18,
    color: "#e6edf3",
  },
  stateBox: { padding: 24, alignItems: "center" },
  stateText: { ...typography.body, textAlign: "center" },
  footer: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  sentNotice: { ...typography.support, fontWeight: "600", textAlign: "center" },
  fixCta: {
    minHeight: 44,
    borderRadius: 12,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  fixCtaText: { ...typography.body, fontWeight: "600" },
  viewerFooter: { ...typography.support, textAlign: "center" },
});
