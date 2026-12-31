// @vitest-environment jsdom
import { act, cloneElement, isValidElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revealShift, TranscriptList } from "./TranscriptList";

const flipped = (style: any): boolean => [style].flat(Infinity).some((part) => part?.transform?.some?.((step: any) => step.scaleY === -1));

const flatListProps = vi.hoisted(() => [] as any[]);

vi.mock("./theme", () => ({ useTheme: () => ({ palette: { info: "#007aff", faint: "#888888", border: "#cccccc", ink: "#111111", card: "#ffffff" } }) }));
vi.mock("react-native", () => {
  const View = ({ children, style }: { children?: ReactNode; style?: unknown }) => <div data-flipped={flipped(style) || undefined}>{children}</div>;
  return {
    View, Text: View, Pressable: View, Platform: { OS: "ios" },
    StyleSheet: { create: (styles: unknown) => styles, compose: (a: unknown, b: unknown) => (a && b ? [a, b] : a ?? b), hairlineWidth: 1 },
    // Like VirtualizedList: an inverted list flips its scroll view and counter-flips
    // the empty element by cloning it with the inversion added to its `style`.
    FlatList: (props: any) => {
      flatListProps.push(props);
      const { data, inverted, ListEmptyComponent } = props;
      const inversion = inverted ? { transform: [{ scaleY: -1 }] } : null;
      const element = isValidElement<any>(ListEmptyComponent) ? ListEmptyComponent : ListEmptyComponent ? <ListEmptyComponent /> : null;
      return <div data-flipped={inverted || undefined}>{!data.length && element ? cloneElement(element, { style: [inversion, element.props.style] }) : null}</div>;
    },
  };
});

// Like the app's EmptyState: it takes no `style` prop.
const Empty = ({ title }: { title: string }) => <p>{title}</p>;

let root: Root;
let container: HTMLDivElement;
const upright = (text: string) => {
  const node = [...container.querySelectorAll("p")].find((item) => item.textContent === text);
  if (!node) throw new Error(`Not rendered: ${text}`);
  let flips = 0;
  for (let at: Element | null = node; at && at !== container; at = at.parentElement) if (at.hasAttribute("data-flipped")) flips += 1;
  return flips % 2 === 0;
};

beforeEach(() => {
  flatListProps.length = 0;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); });

describe("TranscriptList empty state", () => {
  it("draws an empty element that ignores style upright inside the inverted list", () => {
    act(() => root.render(<TranscriptList data={[]} renderItem={() => null} ListEmptyComponent={<Empty title="No conversation yet" />} />));
    expect(upright("No conversation yet")).toBe(true);
  });

  it("draws an empty component type upright too", () => {
    const NotReadable = () => <Empty title="Not readable on this phone yet" />;
    act(() => root.render(<TranscriptList data={[]} renderItem={() => null} ListEmptyComponent={NotReadable} />));
    expect(upright("Not readable on this phone yet")).toBe(true);
  });
});

// #979: a text field in a card at the latest edge, once the keyboard has shortened the list.
describe("bringing a view inside the transcript into sight", () => {
  it("moves the content only as far as the view needs", () => {
    // What can be seen runs from 100 to 400.
    expect(revealShift(180, 44, 100, 400)).toBe(0);
    // Pushed off the top by the keyboard: down, until its top is in sight.
    expect(revealShift(40, 44, 100, 400)).toBe(60);
    // Behind the composer: up, until its foot is in sight.
    expect(revealShift(380, 44, 100, 400)).toBe(-24);
    // Taller than the room: its top.
    expect(revealShift(150, 400, 100, 400)).toBe(-50);
  });
});

describe("TranscriptList streaming render stability", () => {
  it("keeps FlatList renderItem and extraData references stable across streaming data updates when Read aloud is enabled", () => {
    const keyExtractor = (item: { id: string; role: string; text: string }) => item.id;
    const renderItem = ({ item }: { item: { id: string; role: string; text: string } }) => <span>{item.text}</span>;

    const tick1 = [
      { id: "u-1", role: "user", text: "Hello" },
      { id: "a-1", role: "assistant", text: "First reply" },
    ];
    act(() => root.render(
      <TranscriptList
        data={tick1}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={() => undefined}
        readingItemId={null}
        readingPaused={false}
      />,
    ));
    const props1 = flatListProps.at(-1)!;

    // Streaming tick appends a new item and even passes a new inline onReadAloud callback.
    const tick2 = [...tick1, { id: "a-2", role: "assistant", text: "Streaming reply" }];
    act(() => root.render(
      <TranscriptList
        data={tick2}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={() => undefined}
        readingItemId={null}
        readingPaused={false}
      />,
    ));
    const props2 = flatListProps.at(-1)!;

    expect(props2.renderItem).toBe(props1.renderItem);
    expect(props2.extraData).toBe(props1.extraData);

    // Changing readingItemId still updates extraData so the active row highlights without replacing renderItem.
    act(() => root.render(
      <TranscriptList
        data={tick2}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={() => undefined}
        readingItemId="a-2"
        readingPaused={false}
      />,
    ));
    const props3 = flatListProps.at(-1)!;
    expect(props3.renderItem).toBe(props1.renderItem);
    expect(props3.extraData).not.toBe(props2.extraData);
  });

  it("invokes the latest onReadAloud callback when a cell does not re-render across loading-to-playing transitions", () => {
    const keyExtractor = (item: { id: string; role: string; text: string }) => item.id;
    const renderItem = ({ item }: { item: { id: string; role: string; text: string } }) => <span>{item.text}</span>;
    const items = [{ id: "a-1", role: "assistant", text: "Hello voice" }];
    const loadingCallback = vi.fn();
    const playingCallback = vi.fn();

    // Render while read-aloud is in loading state (readingItemId="a-1", readingPaused=false).
    act(() => root.render(
      <TranscriptList
        data={items}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={loadingCallback}
        readingItemId="a-1"
        readingPaused={false}
      />,
    ));
    const cell = flatListProps.at(-1)!.renderItem({ item: items[0], index: 0 });

    // Transition loading -> playing: onReadAloud changes, but readingItemId and readingPaused stay identical.
    act(() => root.render(
      <TranscriptList
        data={items}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={playingCallback}
        readingItemId="a-1"
        readingPaused={false}
      />,
    ));

    // Find the Pressable inside the previously rendered cell and invoke its onPress without re-rendering the cell.
    const findPressableOnPress = (node: any): (() => void) | undefined => {
      if (!node || typeof node !== "object") return undefined;
      if (node.props?.testID === "read-aloud-action-a-1") return node.props.onPress;
      const kids = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
      for (const child of kids) {
        const found = findPressableOnPress(child);
        if (found) return found;
      }
      return undefined;
    };
    const onPress = findPressableOnPress(cell);
    expect(onPress).toBeTypeOf("function");
    onPress!();

    expect(loadingCallback).not.toHaveBeenCalled();
    expect(playingCallback).toHaveBeenCalledWith("a-1", "Hello voice");
  });

  it("lazily attaches Read aloud only to the final block of a multi-block markdown reply and assembles full text on tap", () => {
    const onReadAloud = vi.fn();
    const items = [
      { key: "prompt:1:0", kind: "turn", row: { key: "prompt:1:0", kind: "prompt", text: "Explain it", startsTurn: true } },
      { key: "final:t1:0", kind: "turn", row: { key: "final:t1:0", kind: "markdown", token: { type: "paragraph", raw: "First paragraph." }, startsTurn: false } },
      { key: "final:t1:1", kind: "turn", row: { key: "final:t1:1", kind: "markdown", token: { type: "paragraph", raw: "Second paragraph." }, startsTurn: false } },
    ];
    const keyExtractor = (item: (typeof items)[number]) => item.key;
    const renderItem = ({ item }: { item: (typeof items)[number] }) => <span>{item.key}</span>;

    act(() => root.render(
      <TranscriptList
        data={items}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={onReadAloud}
        readingItemId={null}
      />,
    ));

    const props = flatListProps.at(-1)!;
    const findPressable = (node: any, testID: string): any => {
      if (!node || typeof node !== "object") return undefined;
      if (node.props?.testID === testID) return node;
      const kids = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
      for (const child of kids) {
        const found = findPressable(child, testID);
        if (found) return found;
      }
      return undefined;
    };

    // Newest-first index 0 is `final:t1:1` (the final markdown block); index 1 is `final:t1:0`; index 2 is the prompt.
    const lastBlockCell = props.renderItem({ item: props.data[0], index: 0 });
    const firstBlockCell = props.renderItem({ item: props.data[1], index: 1 });
    const promptCell = props.renderItem({ item: props.data[2], index: 2 });

    expect(findPressable(promptCell, "read-aloud-action-final:t1")).toBeUndefined();
    expect(findPressable(firstBlockCell, "read-aloud-action-final:t1")).toBeUndefined();
    const readBtn = findPressable(lastBlockCell, "read-aloud-action-final:t1");
    expect(readBtn).toBeDefined();

    // Even if earlier history is prepended before the user taps, lazy lookup still resolves the full joined text.
    const prepended = [
      { key: "prompt:0:0", kind: "turn", row: { key: "prompt:0:0", kind: "prompt", text: "Earlier", startsTurn: true } },
      ...items,
    ];
    act(() => root.render(
      <TranscriptList
        data={prepended}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onReadAloud={onReadAloud}
        readingItemId={null}
      />,
    ));

    readBtn.props.onPress();
    expect(onReadAloud).toHaveBeenCalledWith("final:t1", "First paragraph.\n\nSecond paragraph.");
  });
});
