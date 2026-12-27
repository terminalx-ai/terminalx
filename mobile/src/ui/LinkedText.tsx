import { Children, isValidElement, memo, useContext, useMemo, type ReactNode } from "react";
import { ActionSheetIOS, Alert, Linking, Platform, Text, type StyleProp, type TextProps, type TextStyle } from "react-native";
import * as Clipboard from "expo-clipboard";
import { isExternalChatUrl, textLinks } from "@terminalx/portable/textLinks";
import { attachmentLinkPath, isChatMediaToken } from "../data/media-path";
import { MediaLinkContext } from "./mediaLink";
import { useTheme } from "./theme";

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return Children.toArray(node).map(extractText).join("");
}

/**
 * Whether opening `href` on tap requires an explicit destination confirmation prompt (S-60).
 * Always confirms `tel:` and `mailto:` links, and any `http:`/`https:` link whose displayed
 * label differs from the actual destination URL (masked Markdown links).
 */
export function needsLinkConfirmation(href: string, labelText: string): boolean {
  if (/^(tel|mailto):/i.test(href)) return true;
  const label = labelText.trim();
  if (!label) return true;
  if (label === href) return false;
  // Bare `www.` autolinks expand to `http://www....` via linkify-it without masking the host.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(label) && /^www\./i.test(label) && href.toLowerCase() === `http://${label.toLowerCase()}`) {
    return false;
  }
  return true;
}

/** User-facing title, destination details, and confirm button label for link confirmation (S-60). */
export function linkConfirmationContent(href: string): { title: string; message: string; actionLabel: string } {
  if (/^tel:/i.test(href)) {
    const number = href.slice(4);
    return { title: "Call number?", message: number, actionLabel: "Call" };
  }
  if (/^mailto:/i.test(href)) {
    const address = href.slice(7);
    return { title: "Open email?", message: address, actionLabel: "Open" };
  }
  let host = href;
  try {
    host = new URL(href).host || href;
  } catch {
    host = href;
  }
  return { title: "Open external link?", message: `Destination: ${host}\n\n${href}`, actionLabel: "Open" };
}

export function ChatLink({ href, children, label, style }: { href: string; children: ReactNode; label?: string; style?: StyleProp<TextStyle> }) {
  const { palette } = useTheme();
  const external = isExternalChatUrl(href);
  const preview = useContext(MediaLinkContext);
  const attachment = preview && !external ? attachmentLinkPath(href) : null;
  const path = attachment?.path ?? null;
  const labelText = label ?? extractText(children);
  const confirmRequired = external && needsLinkConfirmation(href, labelText);
  const fail = (cause: unknown) => Alert.alert("Could not open link", cause instanceof Error ? cause.message : "Try again.");
  const open = () => { void Linking.openURL(href).catch(fail); };
  const copy = () => { void Clipboard.setStringAsync(href).catch((cause) => Alert.alert("Could not copy link", cause instanceof Error ? cause.message : "Try again.")); };
  const activate = () => {
    if (preview && path) return preview(path);
    if (!external) return actions();
    if (!confirmRequired) return open();
    const { title, message, actionLabel } = linkConfirmationContent(href);
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      { text: "Copy link", onPress: copy },
      { text: actionLabel, onPress: open },
    ]);
  };
  const actions = () => {
    if (Platform.OS === "ios") {
      const options = external ? ["Open link", "Copy link", "Cancel"] : ["Copy link", "Cancel"];
      ActionSheetIOS.showActionSheetWithOptions({ options, cancelButtonIndex: options.length - 1, title: href }, (index) => {
        if (index === options.indexOf("Open link")) open();
        else if (index === options.indexOf("Copy link")) copy();
      });
    } else {
      Alert.alert("Link", href, [...(external ? [{ text: "Open link", onPress: open }] : []), { text: "Copy link", onPress: copy }, { text: "Cancel", style: "cancel" }]);
    }
  };
  const previewLabel = attachment?.kind === "document" ? "Preview document" : "Preview media";
  // File references belong to the paired host. They still expose their full
  // destination for copying; executable URL schemes never reach Linking.
  return <Text accessibilityRole="link" accessibilityHint={path ? "Tap to preview. Hold to copy the link." : external ? (confirmRequired ? "Tap to confirm destination before opening. Hold to copy the link." : "Tap to open. Hold to copy the link.") : "Tap to copy this file reference."}
    accessibilityActions={[{ name: "activate", label: path ? previewLabel : external ? "Open link" : "Link actions" }, { name: "copy", label: "Copy link" }]}
    onAccessibilityAction={({ nativeEvent }) => { if (nativeEvent.actionName === "copy") copy(); else if (nativeEvent.actionName === "activate") activate(); }}
    onPress={activate} onLongPress={actions} style={[{ color: palette.accent, textDecorationLine: "underline" }, style]}>{children}</Text>;
}

const PROSE_EXT_PATTERN =
  "png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|heic|heif|jxl|psd|mp4|m4v|mov|webm|pdf|markdown|md|html?|txt|csv|json|svg|docx|pptx|xlsx|rtf";
const BARE_DOC_EXT = /\.(?:pdf|html?|docx|pptx|xlsx|rtf)$/i;
const PROSE_MEDIA_PATH_RE = new RegExp(
  `(?<=^|[\\s(\\[])(?:chat-media:[^:\\s/\\\\\\0]+:\\d+:\\d+|(?:[A-Za-z]:[\\\\/]|\\/|\\.{1,2}[\\\\/]|[\\w.@+-]+[\\\\/])[^\\s\`'"<>()\\[\\]{},;!?]*\\.(?:${PROSE_EXT_PATTERN})(?![\\w.])|[^\\s\`'"<>()\\[\\]{},;!?/:\\\\]+\\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|heic|heif|jxl|psd|mp4|m4v|mov|webm|pdf|html?|docx|pptx|xlsx|rtf)(?![\\w.]))`,
  "gi",
);

function isStandaloneAttachmentPath(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  if (isChatMediaToken(trimmed)) return true;
  const hasRootPrefix = /^(?:\.?\/|\.?\\|[A-Za-z]:[\\/]|file:\/\/\/)/i.test(trimmed);
  if (/\s/.test(trimmed) && !hasRootPrefix) return false;
  const match = attachmentLinkPath(trimmed);
  if (!match) return false;
  if (match.kind !== "document") return true;
  return hasRootPrefix || trimmed.includes("/") || trimmed.includes("\\") || BARE_DOC_EXT.test(match.path);
}

function linkifyPlainSegment(segment: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  let idx = 0;
  for (const m of segment.matchAll(PROSE_MEDIA_PATH_RE)) {
    const start = m.index ?? 0;
    const raw = m[0];
    // Skip UNC-prefixed matches (`//host/...` or `\\host\...`).
    const before = segment.slice(Math.max(0, start - 2), start);
    if (before.endsWith("//") || before.endsWith("\\\\")) continue;
    const match = attachmentLinkPath(raw);
    if (!match) continue;
    if (start > cursor) out.push(segment.slice(cursor, start));
    out.push(<ChatLink key={`${keyPrefix}:p:${idx++}`} href={raw} label={raw}>{raw}</ChatLink>);
    cursor = start + raw.length;
  }
  if (out.length === 0) return [segment];
  if (cursor < segment.length) out.push(segment.slice(cursor));
  return out;
}

export function linkedText(text: string): ReactNode[] {
  // A standalone file path (often in a code span) has no URL scheme to linkify.
  if (isStandaloneAttachmentPath(text)) {
    return [<ChatLink key={0} href={text.trim()}>{text}</ChatLink>];
  }
  const nodes: ReactNode[] = [];
  for (const [index, part] of textLinks(text).entries()) {
    if (part.href) {
      nodes.push(<ChatLink key={index} href={part.href} label={part.text}>{part.text}</ChatLink>);
    } else {
      nodes.push(...linkifyPlainSegment(part.text, String(index)));
    }
  }
  return nodes;
}

export const LinkedText = memo(function LinkedText({ children, ...props }: TextProps & { children: string }) {
  const content = useMemo(() => linkedText(children), [children]);
  return <Text {...props} selectable>{content}</Text>;
});
