// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MediaPreviewProvider } from "./transcript-tools/MediaPreviewRow";
import { mediaLinkPath } from "../data/media-path";
import { Markdown } from "./Markdown";

// Exercise real native primitives through their web adapter; formatting and
// horizontal scrolling must be visible in the rendered output, not a mock.
const clipboardMock = vi.hoisted(() => ({ setStringAsync: vi.fn(async () => true) }));
const hapticsMock = vi.hoisted(() => ({
  impactAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("react-native", () => vi.importActual("react-native-web"));
vi.mock("expo-clipboard", () => clipboardMock);
vi.mock("expo-haptics", () => hapticsMock);
vi.mock("./theme", () => ({ useTheme: () => ({ palette: {
  ink: "#222222", muted: "#777777", accent: "#a96f27", raised: "#eeeeee", border: "#cccccc", card: "#ffffff", page: "#fafafa",
  info: "#1e40af", success: "#14532d", warning: "#78350f", danger: "#991b1b",
} }) }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const render = async (text: string) => { await act(async () => root.render(<Markdown text={text} />)); };

it("draws bold and inline code, headings, nested lists, and selectable code blocks", async () => {
  await render("# Heading\n\n**Important** and `value`\n\n3. First\n4. Second\n   - Nested\n\n```ts\nconst answer = 42;\n```\n\n> A quote");
  expect(container.querySelector('[role="heading"]')?.textContent).toBe("Heading");
  const bold = [...container.querySelectorAll("span")].find((node) => node.textContent === "Important");
  expect(bold && getComputedStyle(bold).fontWeight).toBe("700");
  const code = [...container.querySelectorAll("span")].find((node) => node.textContent === "value");
  expect(code && getComputedStyle(code).fontFamily).toContain("monospace");
  expect(container.textContent).toContain("3.First");
  expect(container.textContent).toContain("4.Second");
  expect(container.textContent).toContain("•Nested");
  const block = container.querySelector('[aria-label="Code block"]');
  expect(block?.textContent).toBe("const answer = 42;");
  expect(block && getComputedStyle(block).overflowX).toBe("auto");
  expect(container.textContent).not.toContain("```");
  expect(container.textContent).toContain("A quote");
});

it("puts a formatted, aligned table in its own horizontal scroller card", async () => {
  await render("| Name | Count | Details |\n| --- | ---: | --- |\n| **Answer** | 42 | `value` |\n| Other | 1 | Long detail |");
  const table = container.querySelector('[aria-label="Markdown table"]');
  expect(table && getComputedStyle(table).overflowX).toBe("auto");
  expect(table?.textContent).toBe("NameCountDetailsAnswer42valueOther1Long detail");
  expect(table?.textContent).not.toContain("|");
  const count = [...table!.querySelectorAll("div")].find((node) => node.textContent === "42" && getComputedStyle(node).textAlign === "right");
  expect(count && getComputedStyle(count).textAlign).toBe("right");
});

it("updates streaming text, renders an unfinished fence, and preserves literal markup in code", async () => {
  await render("**Partial");
  await render("**Complete**\n\n```xml\n<task-notification>example</task-notification>\n**literal**");
  expect(container.textContent).toContain("Complete");
  expect(container.textContent).not.toContain("**Complete**");
  expect(container.querySelector('[aria-label="Code block"]')?.textContent).toBe("<task-notification>example</task-notification>\n**literal**");
});

it("decodes prose entities, preserves code, and only activates external web or mail links", async () => {
  await render('A &amp; B &lt; C\n\n`&amp;`\n\n[Web](https://example.com) [Mail](mailto:test@example.com) [File](file:///tmp/test) [Unsafe](javascript:alert%281%29)');
  expect(container.textContent).toContain("A & B < C");
  expect(container.textContent).toContain("&amp;");
  expect([...container.querySelectorAll('[role="link"]')].map((node) => node.textContent)).toEqual(["Web", "Mail", "File"]);
});

it("renders Codex file citations as the desktop does: a file chip for an output, a labelled link in a sentence (#776)", async () => {
  const output = ':codex-file-citation{path="/abs/path/report.xlsx" artifact_kind="workbook" purpose="output"}';
  await render(`Here is the summary workbook.\n\n${output}\n\nThe review of :codex-file-citation{path="/abs/report.xlsx" sheet="Revenue Model" range="C27" purpose="source"} is due *Friday*, see :codex-file-citation{path="/abs/review.pdf" page_number="3"} and :codex-file-citation{path="https://docs.google.com/spreadsheets/d/1Ab/edit"}.\n\n\`${output}\``);
  expect([...container.querySelectorAll('[role="link"]')].map((node) => node.textContent)).toEqual(["report.xlsx", "report.xlsx · Revenue Model!C27", "review.pdf · p. 3", "Google Sheets file"]);
  expect(container.textContent).toContain("The review of report.xlsx · Revenue Model!C27 is due Friday, see review.pdf · p. 3 and Google Sheets file.");
  // Only the code span still shows the marker.
  expect(container.textContent?.split("codex-file-citation")).toHaveLength(2);
  // The output is a bordered chip; a citation in a sentence is not.
  const box = (index: number) => getComputedStyle(container.querySelectorAll('[role="link"]')[index].parentElement!.parentElement!).borderTopWidth;
  expect([box(0), box(1)]).toEqual(["1px", "0px"]);
});

it("renders a copyable code fence with language badge, copies text, and triggers haptics", async () => {
  clipboardMock.setStringAsync.mockClear();
  hapticsMock.impactAsync.mockClear();
  await render("```rust\nfn main() {}\n```");
  expect(container.textContent).toContain("rust");
  const copyBtn = container.querySelector('[aria-label="Copy code"]') as HTMLElement | null;
  expect(copyBtn).not.toBeNull();
  await act(async () => {
    copyBtn!.click();
    await Promise.resolve();
  });
  expect(clipboardMock.setStringAsync).toHaveBeenCalledWith("fn main() {}");
  expect(hapticsMock.impactAsync).toHaveBeenCalledWith("light");
  expect(container.textContent).toContain("Copied");
});

it("renders GitHub-style alert callouts with semantic labels while keeping normal blockquotes intact", async () => {
  await render("> [!WARNING]\n> Check credentials before pushing.\n\n> Plain quote");
  const callout = container.querySelector('[aria-label="Warning callout"]');
  expect(callout).not.toBeNull();
  expect(callout?.textContent).toContain("Warning");
  expect(callout?.textContent).toContain("Check credentials before pushing.");
  expect(callout?.textContent).not.toContain("[!WARNING]");
  expect(container.textContent).toContain("Plain quote");
});

it("previews a desktop video link and Markdown image on tap using the paired session", async () => {
  const load = vi.fn(async () => ({ status: "loading" as const }));
  const loader = { supported: true, load, get: () => ({ status: "loading" as const }), clear: vi.fn() };
  await act(async () => root.render(
    <MediaPreviewProvider loader={loader}>
      <Markdown text={"[Watch](file:///workspace/My%20clip.MP4)\n\n![Screenshot](./out/chart.png)"} />
    </MediaPreviewProvider>,
  ));
  expect(load).not.toHaveBeenCalled();
  const links = container.querySelectorAll<HTMLElement>('[role="link"]');
  expect([...links].map((el) => el.textContent)).toEqual(["Watch", "Screenshot"]);
  await act(async () => links[0].click());
  expect(load).toHaveBeenCalledWith("/workspace/My clip.MP4");
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Close media preview"]')!.click());
  await act(async () => links[1].click());
  expect(load).toHaveBeenLastCalledWith("out/chart.png");
});

it("keeps external, malformed, executable and escaping references out of the preview loader", () => {
  for (const href of ["file://another-mac/x.png", "//host/a.png", "\\\\host\\share\\a.png", "data:image/png,x.png", "javascript:foo.mp4",
    "file:///work/%2e%2e/clip.mp4", "./%2Fother/a.png", "bad%xx.png", "a.svg", "https://a/b.mp4"]) {
    expect(mediaLinkPath(href), href).toBeNull();
  }
  expect(mediaLinkPath("file://localhost/work/chart%231.png#view")).toBe("/work/chart#1.png");
  expect(mediaLinkPath("dir\\a.png")).toBe("dir/a.png");
  expect(mediaLinkPath("C:\\Users\\dev\\clip.mp4")).toBe("C:/Users/dev/clip.mp4");
});
