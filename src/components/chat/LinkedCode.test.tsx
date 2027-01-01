import { cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { searchRanges } from "@/lib/chatSearchHighlights";
import { Markdown } from "./Markdown";

const theme = vi.hoisted(() => ({ mode: "light" }));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: theme.mode }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn(), revealItemInDir: vi.fn() }));

beforeEach(() => { theme.mode = "light"; });
afterEach(cleanup);

const lines = (count: number, name = "a") => Array.from({ length: count }, (_, i) => (i % 7 ? `const ${name}${i} = ${i};` : ""));
const fence = (code: readonly string[]) => `\`\`\`ts\n${code.join("\n")}\n\`\`\``;
const context = { sessionId: "s", cwd: "/workspace" };
const draw = (text: string) => baseRender(<Markdown text={text} linkContext={context} />, { wrapper: TooltipProvider });
const body = (view: { container: HTMLElement }) => view.container.querySelector("pre code")!;
const colourOf = (view: { container: HTMLElement }, word: string) => [...body(view).querySelectorAll<HTMLElement>("span[style]")].find((span) => span.textContent === word)?.style.color;
const patiently = { timeout: 8_000 };

it.each([["light", "rgb(215, 58, 73)"], ["dark", "rgb(249, 117, 131)"]])("colours a block with a link in the %s theme", async (mode, colour) => {
  theme.mode = mode;
  const view = draw(fence(["// https://example.com", "const a = 1;"]));
  await waitFor(() => expect(colourOf(view, "const")).toBe(colour), patiently);
  expect(screen.getByRole("link")).toBeTruthy();
});

it("draws a long block at once with all its words, and its colours and frame as those of any other", async () => {
  const code = lines(401);
  const [short, long] = [draw(fence(lines(20))), draw(fence(code))];
  expect(body(long).textContent).toBe(code.join("\n"));
  await waitFor(() => { for (const view of [short, long]) expect(body(view).querySelector("span[style]")).not.toBeNull(); }, patiently);
  await waitFor(() => expect([...body(long).querySelectorAll("span[style]")].filter((span) => span.textContent === "const")).toHaveLength(code.filter(Boolean).length), patiently);
  expect(body(long).textContent).toBe(code.join("\n"));
  // Each part is a box of its own: else the browser lays out all lines for each.
  expect(body(long).querySelectorAll(":scope > span.block")).toHaveLength(9);
  expect(colourOf(long, "const")).toBe("rgb(215, 58, 73)");
  // One frame, one place that scrolls sideways, a button to copy.
  const frame = (view: { container: HTMLElement }) => ["code-block", "code-block-header", "code-block-actions", "code-block-body"].map((name) => view.container.querySelector(`[data-streamdown="${name}"]`)?.className);
  // Its own name for the language is only on the library's.
  expect(frame(long)).toEqual(frame(short).map((name) => name?.replace("language-ts ", "")));
  const box = (view: { container: HTMLElement }) => view.container.querySelector<HTMLElement>('[data-streamdown="code-block-body"]')!;
  expect(box(long).style.maxHeight).toBe(box(short).style.maxHeight);
  expect(box(long).style.maxHeight).toBeTruthy();
}, 12_000);

it("is found far down and over the seam of two parts, before and after its colours have come", async () => {
  const code = lines(450);
  const view = draw(fence(code));
  const over = `${code[99]} ${code[100]}`;
  const found = () => [searchRanges(body(view) as HTMLElement, "a449 = 449", true), searchRanges(body(view) as HTMLElement, over, true)].map((ranges) => ranges.map((range) => range.toString().replace(/\s+/g, " ")));
  expect(found()).toEqual([["a449 = 449"], [over]]);
  await waitFor(() => expect([...body(view).querySelectorAll("span[style]")].some((span) => span.textContent?.includes("a449"))).toBe(true), patiently);
  expect(found()).toEqual([["a449 = 449"], [over]]);
}, 12_000);

it("draws only the parts of a growing block that change, with their links", async () => {
  const code = [...lines(420), "// https://example.com/end"];
  const view = draw(fence(code));
  await waitFor(() => expect(colourOf(view, "// ")).toBeTruthy(), patiently);
  const first = body(view).querySelector("span[style]")!;
  const grown = [...code, "const last = 1;"];
  view.rerender(<Markdown text={fence(grown)} linkContext={context} />);
  expect(body(view).textContent).toBe(grown.join("\n"));
  expect(body(view).querySelector("span[style]")).toBe(first);
  expect(colourOf(view, "const")).toBe("rgb(215, 58, 73)");
  expect(screen.getByRole("link").textContent).toBe("https://example.com/end");
}, 12_000);

it("shows the end of a long block while it is written, until the reader scrolls up in it", () => {
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(9_000);
  const text = (count: number) => <Markdown text={fence(lines(count)).slice(0, -4)} streaming linkContext={context} />;
  const view = baseRender(text(420), { wrapper: TooltipProvider });
  const box = view.container.querySelector<HTMLElement>('[data-streamdown="code-block-body"]')!;
  expect(box.scrollTop).toBe(9_000);
  height.mockReturnValue(9_500);
  view.rerender(text(425));
  expect(box.scrollTop).toBe(9_500);
  box.scrollTop = 100;
  fireEvent.scroll(box);
  view.rerender(text(430));
  expect(box.scrollTop).toBe(100);
  height.mockRestore();
});

it("makes no link in a long block that must not have any", () => {
  baseRender(<Markdown text={fence([...lines(420), "// https://example.com/end"])} webLinksOnly />, { wrapper: TooltipProvider });
  expect(screen.queryByRole("link")).toBeNull();
});
