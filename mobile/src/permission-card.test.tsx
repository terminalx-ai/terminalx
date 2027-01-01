// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PendingAsk, Turn } from "@terminalx/portable/transcript";
import { PermissionCard, TurnCard } from "./ui/transcript";

vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("./ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("lucide-react-native", () => ({ SquareTerminal: () => null }));
vi.mock("react-native", () => {
  const Box = ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>;
  const Inline = ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>;
  return {
    View: Box, Text: Inline,
    Platform: { OS: "web", select: ({ default: fallback }: any) => fallback },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress }: any) => <button onClick={onPress}>{children}</button>,
    ActionSheetIOS: {}, Alert: { alert: vi.fn() }, Linking: { openURL: vi.fn() },
  };
});
vi.mock("./ui/primitives", () => ({
  Button: ({ label, onPress, disabled }: any) => <button disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const draw = (node: ReactNode) => act(() => root.render(node));
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);

// #775: the phone says what the desktop card says. In bypass mode Claude Code's own safety check asked, and the agent's description is labelled as the agent's.
const reason = "Claude Code's safety check wants approval for this command. Full access doesn't cover commands it can't verify.";
const ask: PendingAsk = {
  requestId: "r", toolUseId: "", seq: 1, kind: "permission", toolName: "Bash", title: "Bash",
  input: { command: 'a=("${(@f)$(printf "x\\ny")}"); echo ${#a}', description: "Clear the composer and type the prompt" },
  description: "Clear the composer and type the prompt", reason,
  options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }],
};

it("says on the phone's card that Claude's safety check asked, apart from the agent's description (#775)", () => {
  const respond = vi.fn();
  draw(<PermissionCard ask={ask} connected answering={false} onRespond={respond} />);
  expect(byTestId("permission-reason")?.textContent).toBe(reason);
  expect(byTestId("permission-agent-note")?.textContent).toBe("Agent: Clear the composer and type the prompt");
  [...container.querySelectorAll("button")].find((button) => button.textContent === "Allow")!.click();
  expect(respond).toHaveBeenCalledWith("allow");

  draw(<PermissionCard ask={{ ...ask, reason: undefined }} connected answering={false} onRespond={vi.fn()} />);
  expect(byTestId("permission-reason")).toBeNull();
  expect(container.textContent).not.toContain("safety check");
});

const asking = (over: Partial<PendingAsk>): PendingAsk => ({ ...ask, title: undefined, description: undefined, reason: undefined, ...over });
const card = (over: Partial<PendingAsk>) => draw(<PermissionCard ask={asking(over)} connected answering={false} onRespond={vi.fn()} />);
const shown = () => container.textContent ?? "";
const button = (start: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent?.startsWith(start));

it("names the file of an ACP edit that only gives its title and locations", () => {
  card({ toolName: "edit", title: "Write hello.txt", input: { locations: [{ path: "src/hello.txt", line: 4 }] } });
  expect(shown()).toContain("Change this file?");
  expect(byTestId("permission-subject")?.textContent).toBe("src/hello.txt");
  expect(shown()).toContain('"line": 4');
});

it("shows the title of a request whose call names nothing", () => {
  card({ toolName: "edit", title: "Write hello.txt", input: { locations: null } });
  expect(byTestId("permission-subject")?.textContent).toBe("Write hello.txt");
});

it.each([
  ["what an edit writes", "Edit", { file_path: "a.ts", old_string: "before", new_string: "after" }, ["a.ts", "before", "after"]],
  ["the files of a patch", "apply_patch", { changes: { "/work/gone.rs": { type: "delete" } } }, ["/work/gone.rs", "delete"]],
  ["an edit that says filePath", "edit", { filePath: "src/charge.ts", newString: "free()" }, ["src/charge.ts", "free()"]],
  ["what a server's tool is sent", "mcp__jira__create_issue", { summary: "Late invoice" }, ["Late invoice"]],
])("shows %s before anything is pressed", (_what, toolName, input, parts) => {
  card({ toolName, title: toolName, input });
  for (const part of parts) expect(shown()).toContain(part);
  expect(button("Show")).toBeUndefined();
});

it("shows a description that is not text", () => {
  card({ toolName: "mcp__jira__create_issue", input: { summary: "Late invoice", description: { type: "doc", content: ["Refund the customer"] } } });
  expect(shown()).toContain("Refund the customer");
});

it("shows the description of a call that also gives a justification", () => {
  card({ toolName: "mcp__jira__create_issue", input: { summary: "Late invoice", description: "Refund the customer", justification: "You asked for it" } });
  expect(shown()).toContain("Refund the customer");
  expect(shown()).toContain("Agent: You asked for it");
});

it("does not pass off what a tool is sent as the agent's own words", () => {
  card({ toolName: "mcp__jira__create_issue", input: { summary: "Late invoice", description: "Refund the customer" } });
  expect(shown()).toContain("Refund the customer");
  expect(byTestId("permission-agent-note")).toBeNull();
});

it("says how much of a long request is left, and shows it when asked", () => {
  card({ toolName: "Write", input: { file_path: "a.txt", content: `${"x".repeat(5_000)}THE END` } });
  expect(shown()).not.toContain("THE END");
  const more = button("Show the rest");
  expect(more?.textContent).toMatch(/[\d,]+ more characters/);
  act(() => more!.click());
  expect(shown()).toContain("THE END");
  expect(button("Show")).toBeUndefined();
});

it("keeps what a command carries beside it one press away", () => {
  card({ toolName: "Bash", input: { command: "ls", timeout: 9 } });
  expect(shown()).not.toContain("timeout");
  act(() => button("Show everything it sends")!.click());
  expect(shown()).toContain("timeout");
});

const answers = () => [...container.querySelectorAll("button")].map((entry) => entry.textContent);
const always = { options: [...ask.options!, { id: "always", label: "Always allow", kind: "allow_always" as const }] };
const cutNote = "\n\n[Too large to show on mobile: 1.2 MB not shown. Open this conversation on your PC to see all of it.]";

it.each([
  ["the command itself", { toolName: "Bash", input: { command: `ls${cutNote}` } }],
  ["a field deep in what a tool is sent", { toolName: "mcp__files__put", input: { file: { parts: ["a", `b${cutNote}`] } } }],
])("offers no yes of any kind when the computer cut %s, says why and where to answer, and keeps Deny", (_what, over) => {
  card({ ...always, ...over });
  expect(answers()).toEqual(["Deny"]);
  expect(byTestId("permission-not-here")?.textContent).toContain("too large to send to the phone");
  expect(byTestId("permission-not-here")?.textContent).toContain("in TerminalX on your computer");
});

it.each([
  ["turns the text around", { toolName: "Bash", input: { command: "ls \u202Efr- mr" } }],
  ["looks like another letter", { toolName: "WebFetch", input: { url: "https://p\u0430ypal.example" } }],
  ["does not show, in a field's name", { toolName: "deploy", input: { "dry\u200Brun": true } }],
  ["does not show, in the folder", { toolName: "Bash", input: { command: "ls" }, cwd: "/work/\u200Bapp" }],
  ["is a lone return in a command", { toolName: "Bash", input: { command: "rm -rf build\r\nls" } }],
])("offers no yes when a character %s", (_what, over) => {
  card({ ...always, ...over });
  expect(answers()).toEqual(["Deny"]);
  expect(byTestId("permission-not-here")?.textContent).toContain("may not be what you read");
});

it("offers every answer for what reads as it is, however long, also in a file with the line ends of Windows", () => {
  card({ ...always, toolName: "Write", input: { file_path: "a.txt", content: `Größe, 日本語 и привет\r\n${"x".repeat(5_000)}` } });
  expect(answers()).toEqual(expect.arrayContaining(["Deny", "Allow", "Always allow"]));
  expect(byTestId("permission-not-here")).toBeNull();
});

it("says the folder a request is about", () => {
  card({ cwd: "/work/storefront" });
  expect(byTestId("permission-folder")?.textContent).toBe("In /work/storefront");
});

it("says on the phone's tool row which of Claude's checks held the call (#775)", () => {
  const turn = (safetyCheck?: string): Turn => ({
    key: "t", seq: 1, ts: "2026-11-06T00:00:00Z", toolCount: 1, editedFiles: 0, live: false,
    work: [{ kind: "tool", key: "c", call: { callId: "c", name: "Bash", toolType: "shell", input: { command: "ls" }, title: "ls", seq: 1, result: { text: "", isError: false, safetyCheck } } }],
  });
  draw(<TurnCard turn={turn("Approved past Claude's dangerous-removal check")} />);
  expect(byTestId("tool-safety-check")?.textContent).toBe("Approved past Claude's dangerous-removal check");
  draw(<TurnCard turn={turn()} />);
  expect(byTestId("tool-safety-check")).toBeNull();
});
