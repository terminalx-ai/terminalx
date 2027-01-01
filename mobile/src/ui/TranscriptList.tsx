import { typography } from "@mobile/ui/typography";
import { createContext, createElement, isValidElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentRef, type ComponentType, type ReactElement } from "react";
import { FlatList, Pressable, StyleSheet, Text, View, type FlatListProps, type ListRenderItemInfo } from "react-native";
import { ArrowDown, Pause, Volume2 } from "lucide-react-native";
import { keyboardDismissMode } from "./keyboard";
import { GlassIconButton } from "./glass";
import { paletteTint } from "./lifecycle/tint";
import { useTheme } from "./theme";

const LATEST_THRESHOLD = 80;
/** Room left between a revealed view and the edge of what can be seen. */
const REVEAL_MARGIN = 12;

/** A view that can say where it is on the screen: any native view. */
export interface Measurable { measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void }

/**
 * How far the list has to move for a view from `top` to `top + height` to sit
 * inside what can be seen (`visibleTop` to `visibleBottom`): positive moves
 * the content down the screen, negative up, zero leaves it. A view taller
 * than the room shows its top.
 */
export function revealShift(top: number, height: number, visibleTop: number, visibleBottom: number): number {
  if (top < visibleTop || height > visibleBottom - visibleTop) return visibleTop - top;
  const bottom = top + height;
  return bottom > visibleBottom ? visibleBottom - bottom : 0;
}

const RevealContext = createContext<(target: Measurable) => void>(() => undefined);
/**
 * Scrolls the transcript until a view inside it can be seen: a text field in
 * a card at the latest edge, once the keyboard has taken its room (#979).
 * Outside a transcript it does nothing.
 */
export function useTranscriptReveal(): (target: Measurable) => void { return useContext(RevealContext); }
const MAINTAIN_POSITION = { minIndexForVisible: 0 };

type ReadAloudTarget = { id: string; text: string };
const EMPTY_ITEMS: readonly never[] = [];

/** Fast equivalent of `key.replace(/:\d+$/, "")` without regex overhead on hot render paths. */
function stripTrailingIndex(key: string): string {
  const colon = key.lastIndexOf(":");
  if (colon < 0 || colon === key.length - 1) return key;
  for (let i = colon + 1; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return key;
  }
  return key.slice(0, colon);
}

function keyForItem<Item>(
  items: readonly Item[],
  index: number,
  keyExtractor?: (item: Item, index: number) => string,
): string {
  return keyExtractor ? keyExtractor(items[index]!, index) : String(index);
}

function markdownBlockMeta(item: unknown, rowKey: string): { prefix: string; raw: string } | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (rec.kind !== "turn" || !rec.row || typeof rec.row !== "object") return null;
  const row = rec.row as Record<string, unknown>;
  if (row.kind !== "markdown" || !row.token || typeof row.token !== "object") return null;
  const token = row.token as Record<string, unknown>;
  const raw = typeof token.raw === "string" ? token.raw : typeof token.text === "string" ? token.text : "";
  const keyStr = typeof row.key === "string" ? row.key : rowKey;
  return { prefix: stripTrailingIndex(keyStr), raw };
}

function hasNonWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 32) return true;
  }
  return text.trim().length > 0;
}

/**
 * O(1) per visible row check deciding whether `chronological[index]` renders a
 * Read aloud button and returning its target id, without scanning or string-joining
 * off-screen rows on every streaming tick.
 */
function resolveReadAloudTargetIdAt<Item>(
  chronological: readonly Item[],
  index: number,
  keyExtractor?: (item: Item, index: number) => string,
): string | null {
  if (index < 0 || index >= chronological.length) return null;
  const rawItem = chronological[index];
  if (!rawItem || typeof rawItem !== "object") return null;
  const item = rawItem as Record<string, unknown>;
  const rowKey = keyForItem(chronological, index, keyExtractor);

  // 1. Paired Session `ConversationItem` (`{ kind: "turn", row: TurnRow }`)
  if (item.kind === "turn" && item.row && typeof item.row === "object") {
    const row = item.row as Record<string, unknown>;
    if (row.kind === "markdown" && row.token && typeof row.token === "object") {
      const meta = markdownBlockMeta(item, rowKey)!;
      // Only attach the Read aloud button to the final consecutive markdown block of this prefix group.
      if (index + 1 < chronological.length) {
        const nextKey = keyForItem(chronological, index + 1, keyExtractor);
        const nextMeta = markdownBlockMeta(chronological[index + 1], nextKey);
        if (nextMeta && nextMeta.prefix === meta.prefix) return null;
      }
      if (hasNonWhitespace(meta.raw)) return meta.prefix;
      for (let i = index - 1; i >= 0; i -= 1) {
        const prevMeta = markdownBlockMeta(chronological[i], keyForItem(chronological, i, keyExtractor));
        if (!prevMeta || prevMeta.prefix !== meta.prefix) break;
        if (hasNonWhitespace(prevMeta.raw)) return meta.prefix;
      }
      return null;
    }
    if (row.kind === "work" && row.item && typeof row.item === "object") {
      const workItem = row.item as Record<string, unknown>;
      if (workItem.kind === "text" && typeof workItem.text === "string" && hasNonWhitespace(workItem.text)) {
        return typeof row.key === "string" ? row.key : rowKey;
      }
    }
    return null;
  }

  // 2. Cloud workspace `Turn` (`{ key, work: WorkItem[], finalText? }`)
  if (typeof item.key === "string" && Array.isArray(item.work)) {
    if (typeof item.finalText === "string" && hasNonWhitespace(item.finalText)) return item.key;
    for (const entry of item.work as Array<Record<string, unknown>>) {
      if (entry?.kind === "text" && typeof entry.text === "string" && hasNonWhitespace(entry.text)) {
        return item.key;
      }
    }
    return null;
  }

  // 3. Generic assistant item (`{ role: "assistant", text: string }`)
  if (item.role === "assistant" && typeof item.text === "string" && hasNonWhitespace(item.text)) {
    return typeof item.id === "string" ? item.id : typeof item.key === "string" ? item.key : rowKey;
  }

  return null;
}

/**
 * Lazily assembles the speakable text for a row only when the user actually taps
 * "Read aloud". If earlier pages shifted indices after the cell rendered, locates
 * the row by `rowKey` or markdown group `targetId` first.
 */
function resolveReadAloudTextAt<Item>(
  chronological: readonly Item[],
  hintIndex: number,
  rowKey: string,
  targetId: string,
  keyExtractor?: (item: Item, index: number) => string,
): string | null {
  let index = hintIndex;
  if (index < 0 || index >= chronological.length || keyForItem(chronological, index, keyExtractor) !== rowKey) {
    index = -1;
    for (let i = chronological.length - 1; i >= 0; i -= 1) {
      if (keyForItem(chronological, i, keyExtractor) === rowKey) {
        index = i;
        break;
      }
    }
    if (index < 0) {
      for (let i = chronological.length - 1; i >= 0; i -= 1) {
        const meta = markdownBlockMeta(chronological[i], keyForItem(chronological, i, keyExtractor));
        if (meta && meta.prefix === targetId) {
          index = i;
          break;
        }
      }
    }
  }
  if (index < 0 || index >= chronological.length) return null;

  const rawItem = chronological[index];
  if (!rawItem || typeof rawItem !== "object") return null;
  const item = rawItem as Record<string, unknown>;
  const resolvedKey = keyForItem(chronological, index, keyExtractor);

  // 1. Paired Session `ConversationItem`
  if (item.kind === "turn" && item.row && typeof item.row === "object") {
    const row = item.row as Record<string, unknown>;
    if (row.kind === "markdown" && row.token && typeof row.token === "object") {
      const meta = markdownBlockMeta(item, resolvedKey)!;
      let start = index;
      while (start > 0) {
        const prevMeta = markdownBlockMeta(chronological[start - 1], keyForItem(chronological, start - 1, keyExtractor));
        if (!prevMeta || prevMeta.prefix !== meta.prefix) break;
        start -= 1;
      }
      let end = index;
      while (end + 1 < chronological.length) {
        const nextMeta = markdownBlockMeta(chronological[end + 1], keyForItem(chronological, end + 1, keyExtractor));
        if (!nextMeta || nextMeta.prefix !== meta.prefix) break;
        end += 1;
      }
      const parts: string[] = [];
      for (let i = start; i <= end; i += 1) {
        const partMeta = markdownBlockMeta(chronological[i], keyForItem(chronological, i, keyExtractor));
        const trimmed = partMeta?.raw.trim() ?? "";
        if (trimmed) parts.push(trimmed);
      }
      const text = parts.join("\n\n").trim();
      return text || null;
    }
    if (row.kind === "work" && row.item && typeof row.item === "object") {
      const workItem = row.item as Record<string, unknown>;
      if (workItem.kind === "text" && typeof workItem.text === "string" && workItem.text.trim()) {
        return workItem.text.trim();
      }
    }
    return null;
  }

  // 2. Cloud workspace `Turn`
  if (typeof item.key === "string" && Array.isArray(item.work)) {
    const parts: string[] = [];
    for (const entry of item.work as Array<Record<string, unknown>>) {
      if (entry?.kind === "text" && typeof entry.text === "string" && entry.text.trim()) {
        parts.push(entry.text.trim());
      }
    }
    if (typeof item.finalText === "string" && item.finalText.trim()) {
      parts.push(item.finalText.trim());
    }
    const text = parts.join("\n\n").trim();
    return text || null;
  }

  // 3. Generic assistant item
  if (item.role === "assistant" && typeof item.text === "string" && item.text.trim()) {
    return item.text.trim();
  }

  return null;
}

/**
 * Extracts speakable assistant message targets from chronological transcript items.
 * Supports paired-session `ConversationItem` rows (grouping multi-block markdown
 * messages onto their final row), cloud-workspace `Turn` objects, and generic
 * `{ role: "assistant", text }` items.
 */
export function resolveReadAloudTargets<Item>(
  items: readonly Item[],
  keyExtractor?: (item: Item, index: number) => string,
): Map<string, ReadAloudTarget> {
  const targets = new Map<string, ReadAloudTarget>();
  let pendingGroup: { prefix: string; lastRowKey: string; parts: string[] } | null = null;

  const flushGroup = () => {
    if (!pendingGroup) return;
    const text = pendingGroup.parts.join("\n\n").trim();
    if (text) targets.set(pendingGroup.lastRowKey, { id: pendingGroup.prefix, text });
    pendingGroup = null;
  };

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] as Record<string, unknown> | null | undefined;
    const rowKey = keyExtractor ? keyExtractor(items[index]!, index) : String(index);
    if (!item || typeof item !== "object") {
      flushGroup();
      continue;
    }

    // 1. Paired Session `ConversationItem` (`{ kind: "turn", row: TurnRow }`)
    if (item.kind === "turn" && item.row && typeof item.row === "object") {
      const row = item.row as Record<string, unknown>;
      if (row.kind === "markdown" && row.token && typeof row.token === "object") {
        const token = row.token as Record<string, unknown>;
        const raw = typeof token.raw === "string" ? token.raw : typeof token.text === "string" ? token.text : "";
        const keyStr = typeof row.key === "string" ? row.key : rowKey;
        const prefix = stripTrailingIndex(keyStr);
        if (pendingGroup && pendingGroup.prefix === prefix) {
          pendingGroup.lastRowKey = rowKey;
          if (raw.trim()) pendingGroup.parts.push(raw.trim());
        } else {
          flushGroup();
          pendingGroup = { prefix, lastRowKey: rowKey, parts: raw.trim() ? [raw.trim()] : [] };
        }
        continue;
      }

      flushGroup();
      if (row.kind === "work" && row.item && typeof row.item === "object") {
        const workItem = row.item as Record<string, unknown>;
        if (workItem.kind === "text" && typeof workItem.text === "string" && workItem.text.trim()) {
          const id = typeof row.key === "string" ? row.key : rowKey;
          targets.set(rowKey, { id, text: workItem.text.trim() });
        }
      }
      continue;
    }

    flushGroup();

    // 2. Cloud workspace `Turn` (`{ key, work: WorkItem[], finalText? }`)
    if (typeof item.key === "string" && Array.isArray(item.work)) {
      const parts: string[] = [];
      for (const entry of item.work as Array<Record<string, unknown>>) {
        if (entry?.kind === "text" && typeof entry.text === "string" && entry.text.trim()) {
          parts.push(entry.text.trim());
        }
      }
      if (typeof item.finalText === "string" && item.finalText.trim()) {
        parts.push(item.finalText.trim());
      }
      const text = parts.join("\n\n").trim();
      if (text) targets.set(rowKey, { id: item.key, text });
      continue;
    }

    // 3. Generic assistant item (`{ role: "assistant", text: string }`)
    if (item.role === "assistant" && typeof item.text === "string" && item.text.trim()) {
      const id = typeof item.id === "string" ? item.id : typeof item.key === "string" ? item.key : rowKey;
      targets.set(rowKey, { id, text: item.text.trim() });
    }
  }

  flushGroup();
  return targets;
}

type Props<Item> = Pick<FlatListProps<Item>, "data" | "renderItem" | "keyExtractor" | "ListEmptyComponent" | "onScroll" | "contentContainerStyle"> & {
  earlier?: ReactElement | null;
  latest?: ReactElement | null;
  /** Room kept at the latest edge for a composer floating over the list, which the latest rows scroll clear of. */
  inset?: number;
  /** Optional scroll target (`ChatFind` active match or `PromptMap` jump); `nonce` forces re-scroll to same item. */
  scrollTarget?: { key: string; nonce: number } | null;
  /** Optional callback to trigger per-message Read Aloud (TTS) for assistant messages (PRO-642). */
  onReadAloud?: (itemId: string, text: string) => void;
  /** Currently playing/paused message id for highlighting the active Read aloud action (PRO-642). */
  readingItemId?: string | null;
  /** Whether the currently active Read aloud item is paused. */
  readingPaused?: boolean;
};

// Give this component a conversation key (or remount its parent) when switching
// agents. Data stays chronological at the call site; native offset zero is the
// latest edge, even before cache/host data or variable-height rows finish layout.
export function TranscriptList<Item>({ data, earlier, latest, onScroll, contentContainerStyle, ListEmptyComponent, inset = 0, scrollTarget = null, keyExtractor, renderItem, onReadAloud, readingItemId = null, readingPaused = false, ...props }: Props<Item>) {
  const { palette } = useTheme();
  const list = useRef<FlatList<Item>>(null);
  const container = useRef<ComponentRef<typeof View>>(null);
  /** How far the list is from its latest edge, as its last scroll said. */
  const offset = useRef(0);
  const following = useRef(true);
  const dragging = useRef(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  // Reuse `data` directly when it is already an array, and build `newestFirst` in a single allocation.
  const chronological = useMemo<readonly Item[]>(
    () => (Array.isArray(data) ? data : data ? Array.from(data) : EMPTY_ITEMS),
    [data],
  );
  const newestFirst = useMemo<readonly Item[]>(() => {
    const len = chronological.length;
    if (len === 0) return EMPTY_ITEMS;
    const reversed = new Array<Item>(len);
    for (let i = 0; i < len; i += 1) {
      reversed[i] = chronological[len - 1 - i]!;
    }
    return reversed;
  }, [chronological]);
  const hasReadAloud = Boolean(onReadAloud);
  const infoSoft = "transparent";
  const infoBorder = paletteTint(palette.info, "57") ?? palette.border;
  // Keep `wrappedRenderItem` referentially stable across streaming ticks so FlatList does not
  // invalidate every mounted cell when `data` updates; active TTS state and theme changes
  // propagate through `extraData` instead.
  const renderStateRef = useRef({
    renderItem,
    onReadAloud,
    chronological,
    keyExtractor,
    readingItemId,
    readingPaused,
    infoBorder,
    infoSoft,
    paletteInfo: palette.info,
    paletteFaint: palette.faint,
  });
  renderStateRef.current = {
    renderItem,
    onReadAloud,
    chronological,
    keyExtractor,
    readingItemId,
    readingPaused,
    infoBorder,
    infoSoft,
    paletteInfo: palette.info,
    paletteFaint: palette.faint,
  };
  const readAloudExtraData = useMemo(
    () => (hasReadAloud ? { readingItemId, readingPaused, infoBorder, info: palette.info, faint: palette.faint, renderItem } : undefined),
    [hasReadAloud, readingItemId, readingPaused, infoBorder, palette.info, palette.faint, renderItem],
  );
  const wrappedRenderItem = useCallback((info: ListRenderItemInfo<Item>) => {
    const current = renderStateRef.current;
    const rendered = current.renderItem ? current.renderItem(info) : null;
    if (!current.onReadAloud) return rendered;
    const chronologicalIndex =
      typeof info.index === "number"
        ? Math.max(0, current.chronological.length - 1 - info.index)
        : Math.max(0, current.chronological.indexOf(info.item));
    const targetId = resolveReadAloudTargetIdAt(current.chronological, chronologicalIndex, current.keyExtractor);
    if (!targetId) return rendered;
    const rowKey = keyForItem(current.chronological, chronologicalIndex, current.keyExtractor);
    const isReading = Boolean(current.readingItemId && current.readingItemId === targetId);
    return (
      <View
        style={[
          isReading && styles.readingRow,
          isReading && { borderColor: current.infoBorder, backgroundColor: current.infoSoft },
        ]}
      >
        {rendered}
        <View style={styles.readAloudRow}>
          <Pressable
            testID={`read-aloud-action-${targetId}`}
            accessibilityRole="button"
            accessibilityLabel={isReading ? (current.readingPaused ? "Resume reading aloud" : "Reading aloud") : "Read aloud"}
            accessibilityState={{ selected: isReading }}
            hitSlop={6}
            onPress={() => {
              const latest = renderStateRef.current;
              const text = resolveReadAloudTextAt(latest.chronological, chronologicalIndex, rowKey, targetId, latest.keyExtractor);
              if (text) latest.onReadAloud?.(targetId, text);
            }}
            style={styles.readAloudBtn}
          >
            {isReading && !current.readingPaused ? (
              <Pause size={12} color={current.paletteInfo} />
            ) : (
              <Volume2 size={15} color={isReading ? current.paletteInfo : current.paletteFaint} />
            )}
            <Text style={[styles.readAloudText, { color: isReading ? current.paletteInfo : current.paletteFaint }]}>
              {isReading ? (current.readingPaused ? "Paused" : "Reading aloud") : "Read aloud"}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }, []);
  // An inverted list counter-flips its empty state through a `style` prop on the
  // element. Host it on a View so components that ignore `style` stay upright.
  const empty = ListEmptyComponent ? <View>{isValidElement(ListEmptyComponent) ? ListEmptyComponent : createElement(ListEmptyComponent as ComponentType)}</View> : undefined;
  const keepLatest = () => {
    if (following.current && !dragging.current) list.current?.scrollToOffset({ offset: 0, animated: false });
  };
  // The list is inverted: a larger offset shows earlier rows, which moves what is drawn down the screen.
  const reveal = useCallback((target: Measurable) => {
    container.current?.measureInWindow((_x, top, _width, height) => target.measureInWindow((_tx, y, _tw, targetHeight) => {
      const shift = revealShift(y, targetHeight, top + REVEAL_MARGIN, top + height - inset - REVEAL_MARGIN);
      if (shift) list.current?.scrollToOffset({ offset: Math.max(0, offset.current + shift), animated: true });
    }));
  }, [inset]);

  // Scroll to a specific row key when requested by ChatFind or PromptMap (PRO-631).
  useEffect(() => {
    if (!scrollTarget || !keyExtractor) return;
    const targetIndex = newestFirst.findIndex((item, index) => keyExtractor(item, index) === scrollTarget.key);
    if (targetIndex < 0) return;
    following.current = targetIndex === 0;
    if (targetIndex > 0) setAwayFromLatest(true);
    try {
      list.current?.scrollToIndex?.({ index: targetIndex, animated: true, viewPosition: 0.5 });
    } catch {
      list.current?.scrollToOffset?.({ offset: targetIndex * 84, animated: true });
    }
  }, [scrollTarget, newestFirst, keyExtractor]);

  return <RevealContext.Provider value={reveal}><View ref={container} style={styles.container}>
    <FlatList
      {...props}
      renderItem={hasReadAloud ? wrappedRenderItem : renderItem}
      extraData={readAloudExtraData}
      keyExtractor={keyExtractor}
      ref={list}
      testID="conversation-transcript"
      data={newestFirst}
      inverted
      onScrollToIndexFailed={({ index, averageItemLength }) => {
        list.current?.scrollToOffset?.({ offset: Math.max(0, index * Math.max(40, averageItemLength)), animated: true });
      }}
      // Native row measurements determine the window. The initial batch stays
      // mounted even while reading history, so keep it small as well.
      initialNumToRender={8}
      maxToRenderPerBatch={8}
      windowSize={5}
      // Anchor history readers during host merges and pagination. While following,
      // leave offset zero fixed: native anchoring of estimated cells can otherwise
      // move the latest edge during the first variable-height layout passes.
      maintainVisibleContentPosition={awayFromLatest ? MAINTAIN_POSITION : undefined}
      automaticallyAdjustContentInsets={false}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={[styles.content, contentContainerStyle, inset ? { paddingTop: 28 + inset } : null]}
      scrollIndicatorInsets={inset ? { top: inset } : undefined}
      keyboardDismissMode={keyboardDismissMode()}
      keyboardShouldPersistTaps="handled"
      scrollEventThrottle={16}
      onScroll={(event) => {
        offset.current = event.nativeEvent.contentOffset.y;
        const away = offset.current > LATEST_THRESHOLD;
        following.current = !away;
        setAwayFromLatest(away);
        onScroll?.(event);
      }}
      onScrollBeginDrag={() => { dragging.current = true; }}
      onScrollEndDrag={() => { dragging.current = false; }}
      onMomentumScrollBegin={() => { dragging.current = true; }}
      onMomentumScrollEnd={() => { dragging.current = false; }}
      onContentSizeChange={keepLatest}
      onLayout={keepLatest}
      ListEmptyComponent={empty}
      ListHeaderComponent={latest ?? undefined}
      ListFooterComponent={earlier ?? undefined}
    />
    {awayFromLatest ? <View style={[styles.jump, { bottom: 20 + inset, borderColor: palette.border, backgroundColor: palette.card }]}><GlassIconButton
      label="Jump to latest"
      icon={<ArrowDown size={18} color={palette.ink} />}
      onPress={() => {
        following.current = true;
        setAwayFromLatest(false);
        list.current?.scrollToOffset({ offset: 0, animated: false });
      }}
    /></View> : null}
  </View></RevealContext.Provider>;
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  // Inversion swaps the physical top/bottom padding as well as header/footer.
  content: { paddingHorizontal: 20, paddingVertical: 16, paddingTop: 28, paddingBottom: 24, gap: 16 },
  jump: { position: "absolute", bottom: 20, alignSelf: "center", zIndex: 10, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, elevation: 4, shadowColor: "#000", shadowOpacity: 0.2, shadowRadius: 6, shadowOffset: { width: 0, height: 2 } },
  readingRow: { borderRadius: 14, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 6 },
  readAloudRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  readAloudBtn: { minHeight: 32, paddingHorizontal: 2, flexDirection: "row", alignItems: "center", gap: 5 },
  readAloudText: { ...typography.dense },
});
