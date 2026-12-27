import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { Token, Tokens } from "marked";
import { decodeHTML } from "entities";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { Check, Copy } from "lucide-react-native";
import { codexFileCitationLabel, isCodexFileOutput } from "@terminalx/portable/codexCitations";
import { useTheme, type Palette } from "./theme";
import { ChatLink, LinkedText, linkedText } from "./LinkedText";
import { MarkdownTable } from "./MarkdownTable";
import { markdownTokens, type CitationToken } from "./markdown-blocks";
import { useStreamingTextReveal } from "./textReveal";

export type CalloutKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

export interface ExtractedCallout {
  kind: CalloutKind;
  label: string;
  tokens: Token[];
}

const CALLOUT_LABELS: Record<CalloutKind, string> = {
  NOTE: "Note",
  TIP: "Tip",
  IMPORTANT: "Important",
  WARNING: "Warning",
  CAUTION: "Caution",
};

const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n?|$)/i;

/**
 * Detects GitHub-style alert callouts (`> [!NOTE]`, `> [!WARNING]`, etc.)
 * inside a blockquote token and returns the callout metadata + remaining tokens.
 */
export function extractCallout(token: Tokens.Blockquote): ExtractedCallout | null {
  const inner = token.tokens;
  if (!inner || inner.length === 0) return null;
  const first = inner[0];
  if (first.type !== "paragraph" && first.type !== "text") return null;

  const rawText = first.text ?? "";
  const match = CALLOUT_RE.exec(rawText);
  if (!match) return null;

  const kind = match[1].toUpperCase() as CalloutKind;
  const remainder = rawText.slice(match[0].length);
  const restTokens: Token[] = [];
  if (remainder.trim().length > 0) {
    restTokens.push(...markdownTokens(remainder));
  }
  restTokens.push(...inner.slice(1));

  return {
    kind,
    label: CALLOUT_LABELS[kind],
    tokens: restTokens,
  };
}

function calloutAccentColor(kind: CalloutKind, palette: Palette): string {
  switch (kind) {
    case "NOTE":
      return palette.info ?? palette.accent;
    case "TIP":
      return palette.success ?? palette.accent;
    case "IMPORTANT":
      return palette.accent;
    case "WARNING":
      return palette.warning ?? palette.accent;
    case "CAUTION":
      return palette.danger ?? palette.accent;
  }
}

// Parse markdown once per changed text, then draw native views. No WebView or
// HTML is involved, including for streamed text and nested table/list content.
export const Markdown = memo(function Markdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const { palette } = useTheme();
  const displayText = useStreamingTextReveal(text, streaming);
  const tokens = useMemo(() => markdownTokens(displayText), [displayText]);
  return <View style={styles.blocks}>{blocks(tokens, palette)}</View>;
});

export const MarkdownBlock = memo(function MarkdownBlock({ token }: { token: Token }) {
  const { palette } = useTheme();
  return <View style={styles.blocks}>{blocks([token], palette)}</View>;
});

function CodeFenceBlock({ language, text, palette }: { language?: string; text: string; palette: Palette }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const onCopy = useCallback(() => {
    void Clipboard.setStringAsync(text)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1800);
        if (typeof Haptics.impactAsync === "function" && Haptics.ImpactFeedbackStyle) {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }, [text]);

  const badge = language?.split(/\s/)[0]?.trim() || "";

  return (
      <View style={[styles.codeBlock, { backgroundColor: palette.card, borderColor: palette.border }]}>
        <View style={[styles.codeHeader, { backgroundColor: palette.raised, borderColor: palette.border }]}>
          <Text style={[styles.language, { color: palette.muted }]}>{badge || "code"}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copied ? "Copied code" : "Copy code"}
            hitSlop={6}
            onPress={onCopy}
            style={({ pressed }) => [styles.copyButton, pressed && styles.copyButtonPressed]}
          >
            {copied ? (
              <Check size={13} color={palette.success ?? palette.accent} />
            ) : (
              <Copy size={13} color={palette.muted} />
            )}
            <Text style={[styles.copyLabel, { color: copied ? (palette.success ?? palette.accent) : palette.muted }]}>
              {copied ? "Copied" : "Copy"}
            </Text>
          </Pressable>
        </View>
        <ScrollView horizontal accessibilityLabel="Code block" contentContainerStyle={styles.codeContent}>
          <LinkedText style={[styles.code, { color: palette.ink }]}>{text}</LinkedText>
        </ScrollView>
      </View>
  );
}

function blocks(tokens: Token[] | undefined, palette: Palette): ReactNode[] {
  return (tokens ?? []).map((token, index) => {
    switch (token.type) {
      case "space": case "def": return null;
      case "heading": {
        const headingStyle =
          token.depth === 1
            ? styles.h1
            : token.depth === 2
              ? styles.h2
              : token.depth === 3
                ? styles.h3
                : styles.h4;
        return (
          <Text
            key={index}
            selectable
            accessibilityRole="header"
            style={[
              styles.body,
              styles.heading,
              headingStyle,
              { color: token.depth >= 5 ? palette.muted : palette.ink },
            ]}
          >
            {inline(token.tokens, palette)}
          </Text>
        );
      }
      case "paragraph": case "text": {
        const output = handedOverFile(token.tokens);
        if (output) return <FileChip key={index} token={output} palette={palette} />;
        return <Text key={index} selectable style={[styles.body, { color: palette.ink }]}>{token.tokens ? inline(token.tokens, palette) : linkedText(token.text)}</Text>;
      }
      case "code":
        return <CodeFenceBlock key={index} language={token.lang} text={token.text} palette={palette} />;
      case "list":
        return <View key={index} style={styles.list}>{token.items.map((item: Tokens.ListItem, itemIndex: number) => <View key={itemIndex} style={styles.listItem}>
          <Text style={[styles.body, styles.marker, { color: palette.muted }]}>{item.task ? item.checked ? "☑" : "☐" : token.ordered ? `${Number(token.start) + itemIndex}.` : "•"}</Text>
          <View style={[styles.blocks, styles.listBody]}>{blocks(item.tokens, palette)}</View>
        </View>)}</View>;
      case "blockquote": {
        const callout = extractCallout(token as Tokens.Blockquote);
        if (callout) {
          const accent = calloutAccentColor(callout.kind, palette);
          return (
            <View
              key={index}
              accessibilityLabel={`${callout.label} callout`}
              style={[
                styles.callout,
                {
                  borderColor: palette.border,
                  borderLeftColor: accent,
                  backgroundColor: palette.raised,
                },
              ]}
            >
              <Text style={[styles.calloutLabel, { color: accent }]}>{callout.label}</Text>
              {callout.tokens.length > 0 ? <View style={styles.blocks}>{blocks(callout.tokens, palette)}</View> : null}
            </View>
          );
        }
        return <View key={index} style={[styles.blocks, styles.quote, { borderColor: palette.accent }]}>{blocks(token.tokens, palette)}</View>;
      }
      case "table":
        return <MarkdownTable key={index} table={token as Tokens.Table} renderCell={(cell) => inline(cell.tokens, palette)} />;
      case "hr":
        return <View key={index} style={[styles.rule, { backgroundColor: palette.border }]} />;
      default:
        return <LinkedText key={index} style={[styles.body, { color: palette.ink }]}>{"text" in token ? token.text : token.raw}</LinkedText>;
    }
  });
}

function inline(tokens: Token[] | undefined, palette: Palette, linkify = true): ReactNode[] {
  return (tokens ?? []).map((token, index) => {
    switch (token.type) {
      case "strong": return <Text key={index} style={styles.strong}>{inline(token.tokens, palette, linkify)}</Text>;
      case "em": return <Text key={index} style={styles.emphasis}>{inline(token.tokens, palette, linkify)}</Text>;
      case "del": return <Text key={index} style={styles.deleted}>{inline(token.tokens, palette, linkify)}</Text>;
      case "codespan": return <Text key={index} style={[styles.inlineCode, { backgroundColor: palette.raised }]}>{linkify ? linkedText(token.text) : token.text}</Text>;
      case "br": return "\n";
      case "link": {
        if (/^(javascript|data|vbscript|blob):/i.test(token.href)) return <Text key={index}>{token.text}</Text>;
        return <ChatLink key={index} href={token.href} label={token.text}>{inline(token.tokens, palette, false)}</ChatLink>;
      }
      case "image": {
        const fallbackName = token.href.split(/[?#]/, 1)[0]?.split(/[\\/]/).pop() || "Image";
        const label = token.text || fallbackName;
        if (!linkify || /^(javascript|data|vbscript|blob):/i.test(token.href)) return <Text key={index}>{label}</Text>;
        return <ChatLink key={index} href={token.href} label={label}>{label}</ChatLink>;
      }
      case "codexFileCitation": {
        // Inside a link's text it stays the text it was: a link cannot hold another.
        if (!linkify) return <Text key={index}>{token.raw}</Text>;
        const { citation } = token as unknown as CitationToken;
        return <ChatLink key={index} href={citation.path}>{codexFileCitationLabel(citation)}</ChatLink>;
      }
      case "text": return token.tokens ? <Text key={index}>{inline(token.tokens, palette, linkify)}</Text> : <Text key={index}>{linkify ? linkedText(decodeHTML(token.text)) : decodeHTML(token.text)}</Text>;
      case "escape": return <Text key={index}>{linkify ? linkedText(decodeHTML(token.text)) : decodeHTML(token.text)}</Text>;
      default: {
        const text = "text" in token ? token.text : token.raw;
        return <Text key={index}>{linkify ? linkedText(text) : text}</Text>;
      }
    }
  });
}

/** A paragraph that is only a cited output file: the file Codex handed over, drawn as a chip. */
function handedOverFile(tokens: Token[] | undefined): CitationToken | undefined {
  const content = (tokens ?? []).filter((token) => !(token.type === "text" && !token.raw.trim()) && token.type !== "br");
  const only = content.length === 1 ? (content[0] as unknown as CitationToken) : undefined;
  return only?.type === "codexFileCitation" && isCodexFileOutput(only.citation) ? only : undefined;
}

function FileChip({ token, palette }: { token: CitationToken; palette: Palette }) {
  return <View style={[styles.fileChip, { backgroundColor: palette.raised, borderColor: palette.border }]}>
    <Text selectable style={[styles.body, styles.strong]}>
      <ChatLink href={token.citation.path} style={styles.fileChipLink}>{codexFileCitationLabel(token.citation)}</ChatLink>
    </Text>
  </View>;
}

const styles = StyleSheet.create({
  blocks: { gap: 10, minWidth: 0 },
  body: { fontSize: 16, lineHeight: 24 },
  heading: { fontWeight: "700", marginTop: 4 },
  h1: { fontSize: 23, lineHeight: 30, letterSpacing: -0.35 },
  h2: { fontSize: 19, lineHeight: 26, letterSpacing: -0.2 },
  h3: { fontSize: 17, lineHeight: 24, letterSpacing: -0.1 },
  h4: { fontSize: 15, lineHeight: 22 },
  strong: { fontWeight: "700" },
  emphasis: { fontStyle: "italic" },
  deleted: { textDecorationLine: "line-through" },
  inlineCode: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 13,
    borderRadius: 4,
  },
  code: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 13, lineHeight: 20 },
  codeBlock: {
    borderRadius: 11,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  codeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeContent: { paddingHorizontal: 12, paddingVertical: 11 },
  language: { fontSize: 11, fontWeight: "600", textTransform: "lowercase", letterSpacing: 0.2 },
  copyButton: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 4, paddingVertical: 1 },
  copyButtonPressed: { opacity: 0.65 },
  copyLabel: { fontSize: 11, fontWeight: "600" },
  list: { gap: 6 },
  listItem: { flexDirection: "row", gap: 8 },
  marker: { minWidth: 24, textAlign: "right", fontVariant: ["tabular-nums"] },
  listBody: { flex: 1 },
  quote: { borderLeftWidth: 3, paddingLeft: 12, paddingVertical: 2 },
  callout: {
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    borderRadius: 10,
    borderCurve: "continuous",
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  calloutLabel: { fontSize: 11, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.5 },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: 4 },
  fileChip: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    borderRadius: 8,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  fileChipLink: { textDecorationLine: "none" },
});
