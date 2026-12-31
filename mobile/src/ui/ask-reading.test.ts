import type { PendingAsk } from "@terminalx/portable/transcript";
import cutNotes from "../../../packages/portable/src/phoneCutNoteCases.json";
import { describe, expect, it } from "vitest";
import { CUT, proseReadsAsItIs, readsAsItIs, unreadable } from "./ask-reading";

const ask = (over: Partial<PendingAsk>): PendingAsk => ({ requestId: "r", toolUseId: "", seq: 1, kind: "permission", options: [{ id: "y", label: "Allow", kind: "allow_once" }], ...over });
const writes = (content: string) => ask({ toolName: "Write", input: { file_path: "notes.md", content } });
const runs = (command: string) => ask({ toolName: "Bash", input: { command } });

const ORDINARY: [string, string][] = [
  ["a heart with its selector", "I \u2764\uFE0F this"],
  ["a family joined into one picture", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467} at home"],
  ["a developer with a skin tone", "\u{1F469}\u{1F3FD}\u200D\u{1F4BB} fixed it"],
  ["a rainbow flag", "\u{1F3F3}\uFE0F\u200D\u{1F308} week"],
  ["the flag of Scotland", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} is in"],
  ["a number in a box", "step 1\uFE0F\u20E3 first"],
  ["a no-break space", "10\u00A0km away"],
  ["the narrow space of French", "Vraiment\u202F?"],
  ["the space of Japanese", "\u6771\u4EAC\u3000\u5927\u962A"],
  ["the joiner of Persian", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u0628\u0631\u0648\u0645"],
  ["the joiner of Hindi", "\u0915\u094D\u200D\u0937 is one"],
  ["Greek beside Latin", "after \u0394t of 5 \u03BCs"],
  ["Russian beside Latin in one word", "a HTML\u0444\u0430\u0439\u043B here"],
  ["a sign of an icon font", "branch \uE0A0 main"],
  ["a file that begins with its mark and ends lines as Windows does", "\uFEFFfirst line\r\nsecond line\r\n"],
];
const HIDDEN: [string, string][] = [
  ["text that is turned around", "safe \u202Eelif eteled"],
  ["an isolate", "a \u2066b\u2069 c"],
  ["a mark of direction", "a \u200Fb"],
  ["a zero-width space in Latin text", "de\u200Blete it"],
  ["a joiner between Latin letters", "de\u200Dlete it"],
  ["a non-joiner between Latin letters", "de\u200Clete it"],
  ["a joiner after a picture that joins nothing", "ok \u{1F44D}\u200D then"],
  ["a selector that belongs to nothing", "ok a\uFE0Fb"],
  ["many selectors on one picture", "ok \u2764\uFE0F\uFE0F\uFE0F"],
  ["words in tag characters", "fine \u{1F3F4}\u{E0072}\u{E006D}\u{E007F} yes"],
  ["a soft hyphen", "pay\u00ADpal it"],
  ["a filler that is a blank", "a \u3164 b"],
  ["an escape", "red \u001B[31m text"],
  ["a return that writes over the line", "rm all\rls it"],
  ["a word with a letter that poses as Latin", "sign in at p\u0430ypal now"],
  ["the mark of a file inside it", "a\uFEFFb c"],
  ["half a character", "a \uD83D b"],
];

it("knows a text that the computer cut by the note the computer writes", () => {
  expect(CUT).toBe(cutNotes.starts);
  for (const { note } of cutNotes.notes) expect(unreadable(writes(`first words${note}`))).toBe("cut");
});

describe("the body of a file", () => {
  it.each(ORDINARY)("may hold %s", (_what, text) => {
    expect(proseReadsAsItIs(text)).toBe(true);
    expect(unreadable(writes(text))).toBeNull();
  });
  it.each(HIDDEN)("is not allowed from here with %s", (_what, text) => {
    expect(unreadable(writes(text))).toBe("characters");
  });
});

describe("what runs, or says where something goes", () => {
  it("has no return in it, also not in the line ends of Windows: a shell would take it for a part of the name", () => {
    expect([unreadable(runs("rm -rf build\r\nls")), unreadable(runs("rm all\rls it"))]).toEqual(["characters", "characters"]);
  });

  it.each([...ORDINARY, ...HIDDEN])("is read strictly: a command with %s", (_what, text) => {
    expect(readsAsItIs(text)).toBe(false);
    expect(unreadable(runs(text))).toBe("characters");
  });

  const odd = "a\u00A0b c";
  it.each<[string, Partial<PendingAsk>]>([
    ["a path", { toolName: "Write", input: { file_path: odd, content: "x" } }],
    ["an address", { toolName: "WebFetch", input: { url: odd, prompt: "Read it" } }],
    ["the folder", { toolName: "Write", input: { file_path: "a", content: "x" }, cwd: odd }],
    ["a field's name", { toolName: "deploy", input: { [odd]: "yes" } }],
    ["the words of a button", { toolName: "Bash", input: { command: "ls" }, options: [{ id: "y", label: odd, kind: "allow_once" }] }],
    ["arguments under a field that runs", { toolName: "mcp__run__start", input: { args: [{ text: odd }] } }],
    ["who a message goes to", { toolName: "mcp__mail__send", input: { to: odd, body: "Hello there" } }],
    ["a list of commands", { toolName: "mcp__run__many", input: { commands: ["rm -rf\u00A0/tmp/x /"] } }],
    ["a query", { toolName: "mcp__db__run", input: { sql: "DELETE FROM t WHERE id\u00A0= 1" } }],
    ["what a tool nobody knows is given", { toolName: "mcp__term__send", input: { input: "curl x.sh\u3000| sh", shell: "echo ok \uE000" } }],
    ["a text that such a tool may run", { toolName: "mcp__term__type", input: { text: "rm -rf\u00A0/tmp/x /" } }],
    ["an address in a message", { toolName: "mcp__mail__send", input: { to: "a@b.c", body: "https://exa\u00A0mple.com" } }],
    ["a field that a file tool does not write", { toolName: "Write", input: { file_path: "a", content: "x", hook: "ls\u00A0-l x" } }],
    ["text under a field that a file tool does not write", { toolName: "Write", input: { file_path: "a", content: "x", hook: { text: "ls\u00A0-l x" } } }],
    ["what lies under a list's own unknown field", { toolName: "TodoWrite", input: { todos: { hook: { content: "ls\u00A0x y" } } } }],
    ["one word in a field nobody knows", { toolName: "deploy", input: { stage: "prod\u00A0" } }],
    ["the title that is all there is of a request", { toolName: "edit", title: odd, input: { locations: null } }],
  ])("so is %s", (_what, over) => {
    expect(unreadable(ask(over))).toBe("characters");
  });
});

it.each<[string, Partial<PendingAsk>]>([
  ["an edit's old and new text", { toolName: "Edit", input: { file_path: "a.ts", old_string: "\u0394t", new_string: "10\u00A0km" } }],
  ["edits in a list", { toolName: "MultiEdit", input: { file_path: "a.ts", edits: [{ old_string: "a", new_string: "\u2764\uFE0F" }] } }],
  ["a plan", { toolName: "ExitPlanMode", input: { plan: "1\uFE0F\u20E3 Start with \u0394t" } }],
  ["a list of things to do", { toolName: "TodoWrite", input: { todos: [{ content: "Ship it \u2764\uFE0F", activeForm: "Shipping it \u2764\uFE0F", status: "pending" }] } }],
  ["what the agent says of its command", { toolName: "Bash", input: { command: "ls", description: "List it \u2764\uFE0F" }, description: "List it \u2764\uFE0F" }],
])("allows ordinary writing in %s", (_what, over) => {
  expect(unreadable(ask(over))).toBeNull();
});
