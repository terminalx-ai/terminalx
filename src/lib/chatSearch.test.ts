import { describe, expect, it } from "vitest";
import { createChatSearchIndex, markdownSearchText, MAX_CHAT_MATCHES, searchText, searchTranscript } from "./chatSearch";
import { buildTranscript, type Transcript, type Turn } from "./transcript";

const turn = (key: string): Turn => ({ key, seq: 1, ts: "", work: [], toolCount: 0, editedFiles: 0, live: false });
const transcript = (turns: Turn[]): Transcript => ({ ...buildTranscript([], false), turns });
const options = { matchCase: false, includeToolOutput: true };

describe("transcript search", () => {
  it("finds a Codex command stored as a string and opens its details", () => {
    const t = turn("t");
    t.work = [{ kind: "tool", key: "k", call: {
      seq: 1, callId: "c", name: "commandExecution", toolType: "other", input: "/bin/zsh -lc 'git status'",
    } }];
    const index = createChatSearchIndex()(transcript([t]));
    expect(searchTranscript(index, "git status", options)[0].section.disclosures).toEqual(["t/fold", "t/call:c"]);
    expect(searchTranscript(index, "git status", { ...options, includeToolOutput: false })).toHaveLength(0);
  });

  it("finds every occurrence in prompts, answers, thinking, absorbed/queued prompts and grouped tool output, in order", () => {
    const t = turn("t");
    t.prompt = { seq: 1, ts: "", text: "Needle needle" };
    t.work = [
      { kind: "reasoning", key: "r", seq: 2, text: "a needle" },
      { kind: "message", key: "m", seq: 3, text: "NEEDLE" },
      { kind: "tool_group", key: "g", name: "Read", calls: [
        { seq: 4, callId: "c1", name: "Read", toolType: "file_read", input: {}, result: { isError: false, text: "unrelated" } },
        { seq: 5, callId: "c2", name: "Read", toolType: "file_read", input: {}, result: { isError: false, text: "needle" } },
      ] },
      { kind: "text", key: "a", seq: 6, text: "The **needle** is in `file.ts`." },
      { kind: "queued", key: "q", seq: 7, text: "needle?" },
    ];
    const index = createChatSearchIndex()(transcript([t]));
    const matches = searchTranscript(index, "needle", options);
    expect(matches.map((match) => match.section.id.split(":").at(-1))).toEqual(["message%3A1", "message%3A1", "r", "message%3A3", "output%3Ac2", "a", "message%3A7"]);
    expect(matches.slice(0, 2).map((m) => [m.from, m.to, m.occurrence])).toEqual([[0, 6, 0], [7, 13, 1]]);
    expect(matches[4].section.disclosures).toEqual(["t/fold", "t/group:c1", "t/call:c2"]);
    expect(searchTranscript(index, "needle", { ...options, matchCase: true })).toHaveLength(5);
    expect(searchTranscript(index, "needle", { ...options, includeToolOutput: false })).toHaveLength(6);
    expect(searchTranscript(index, "", options)).toEqual([]);
    expect(searchTranscript(index, "  ", options)).toEqual([]);
  });

  it("searches visible Markdown words across formatting, entities, tables and code; not markup or link destinations", () => {
    const source = "# Error **in** [file](https://hidden.test)\n\nA &amp; B and `a.*b`\n\n| Path | Status |\n| --- | --- |\n| x.ts | failed |\n\n```ts\nconst value = 1;\n```";
    expect(markdownSearchText(source)).toBe("Error in file A & B and a.*b Path Status x.ts failed const value = 1;");
    const t = { ...turn("t"), work: [{ kind: "text" as const, key: "a", seq: 2, text: source }] };
    const index = createChatSearchIndex()(transcript([t]));
    expect(searchTranscript(index, "Error in file", options)).toHaveLength(1);
    expect(searchTranscript(index, "a.*b", options)).toHaveLength(1);
    expect(searchTranscript(index, "hidden.test", options)).toHaveLength(0);
  });

  it("keeps Unicode offsets and treats special characters literally", () => {
    const t = { ...turn("t"), prompt: { seq: 1, ts: "", text: "İ Σ σ ς 😀 a.*b [file]" } };
    const index = createChatSearchIndex()(transcript([t]));
    expect(searchTranscript(index, "σ", options).map((m) => [m.from, m.to])).toEqual([[2, 3], [4, 5], [6, 7]]);
    expect(searchTranscript(index, "😀", options)[0]).toMatchObject({ from: 8, to: 10 });
    expect(searchTranscript(index, "[file]", options)).toHaveLength(1);
  });

  it("preserves boundary spaces and Unicode offsets when collapsing mixed whitespace", () => {
    const text = "\tİ\r\nΣ  \u00a0😀\u2028a.*b\uFEFF";
    expect(searchText(text)).toBe(" İ Σ 😀 a.*b ");
    expect(searchText("")).toBe("");
    expect(searchText("\t\r\n\u00a0")).toBe(" ");
    expect(searchText("already normalized\u200b")).toBe("already normalized\u200b");
    const t = { ...turn("t"), prompt: { seq: 1, ts: "", text } };
    const index = createChatSearchIndex()(transcript([t]));
    expect(searchTranscript(index, "σ", options)[0]).toMatchObject({ from: 3, to: 4 });
    expect(searchTranscript(index, "😀", options)[0]).toMatchObject({ from: 5, to: 7 });
    expect(searchTranscript(index, "\r\n a.*b\t", options)[0]).toMatchObject({ from: 7, to: 13 });
  });

  it("normalizes whitespace runs without trimming boundaries or changing Unicode match offsets", () => {
    const t = { ...turn("spaces"), prompt: { seq: 1, ts: "", text: "\t\r\nİ\u00a0\u2003😀\t\tσ\u2028\u2029a.*b \r\n" } };
    const index = createChatSearchIndex()(transcript([t]));
    expect(index[0].text).toBe(" İ 😀 σ a.*b ");
    expect(searchTranscript(index, "\u00a0😀\r\nσ\t", options)).toMatchObject([{ from: 2, to: 8 }]);
    expect(searchTranscript(index, "a.*b", options)).toMatchObject([{ from: 8, to: 12 }]);
  });

  it("indexes error summaries and the agent's details separately", () => {
    const t = turn("failed");
    t.work = [{ kind: "error", key: "err", seq: 1, text: "request failed", detail: "missing credential" }];
    t.completed = { status: "error", ts: "" };
    t.finalText = "Launch failed";
    t.detail = "missing executable";
    const matches = searchTranscript(createChatSearchIndex()(transcript([t])), "missing", options);
    expect(matches.map((match) => match.section.id)).toEqual(["chat-find:failed:err%3Adetail", "chat-find:failed:failure-detail"]);
    expect(matches[0].section.disclosures).toEqual(["failed/fold"]);
  });

  it("indexes output beyond the display truncation and reuses settled turns when new output arrives", () => {
    const first = turn("first");
    first.work = [{ kind: "tool", key: "read", call: { callId: "read", seq: 2, name: "Read", toolType: "file_read", input: {}, result: { isError: false, text: "x".repeat(25000) + "needle" } } }];
    const index = createChatSearchIndex();
    const before = index(transcript([first]));
    const after = index(transcript([first, { ...turn("second"), prompt: { seq: 3, ts: "", text: "new needle" } }]));
    expect(after[0]).toBe(before[0]);
    expect(searchTranscript(after, "needle", options)).toHaveLength(2);
  });

  it("answers queries over a prepared 2,000-turn transcript in under 100 ms of CPU time", () => {
    const turns = Array.from({ length: 2000 }, (_, i) => ({
      ...turn(`t${i}`),
      prompt: { seq: i * 3, ts: "", text: `Inspect file ${i}.ts` },
      work: [
        { kind: "text" as const, key: `a${i}`, seq: i * 3 + 1, text: `The **error** in file ${i}.ts is fixed.\n\n` + "Ordinary explanation. ".repeat(40) },
        { kind: "tool" as const, key: `c${i}`, call: { callId: `c${i}`, seq: i * 3 + 2, name: "Read", toolType: "file_read", input: {}, result: { isError: false, text: "tool output\n".repeat(200) + "error" } } },
      ],
    }));
    const index = createChatSearchIndex()(transcript(turns));
    // As in TabView.send's performance check, measure the work rather than
    // a shared runner's scheduling delay. The median avoids a cold-call/GC
    // outlier; retain a wall-time bound too, so a blocking wait still fails.
    const cpu: number[] = [];
    const wall: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      const cpuStarted = process.cpuUsage();
      const started = performance.now();
      const matches = searchTranscript(index, "error", options);
      wall.push(performance.now() - started);
      const used = process.cpuUsage(cpuStarted);
      cpu.push((used.user + used.system) / 1000);
      expect(matches).toHaveLength(4000);
    }
    const median = (times: number[]) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
    expect(median(cpu), `CPU times: ${cpu.join(", ")} ms`).toBeLessThan(100);
    expect(median(wall), `Wall times: ${wall.join(", ")} ms`).toBeLessThan(400);
    expect(searchTranscript(index, "o", options)).toHaveLength(MAX_CHAT_MATCHES);
  });

  it("extracts visible text across GFM tables, code blocks, links, images, escapes, entities, and lists", () => {
    expect(markdownSearchText("")).toBe("");
    expect(markdownSearchText("   \n\t\n  ")).toBe("");
    expect(markdownSearchText("# H1\n## Sub ##\nHeading\n===\nSubheading\n---")).toBe("H1 Sub Heading Subheading");
    expect(markdownSearchText("*em* _em_ **strong** __strong__ ***both*** ~~strike~~ ~one~")).toBe("em em strong strong both strike one");
    expect(markdownSearchText("foo_bar_baz and _italic_ and foo__bar__baz and 2 * 3 * 4")).toBe("foo_bar_baz and italic and foo__bar__baz and 2 * 3 * 4");
    expect(markdownSearchText("This is **bold\nacross lines** and [a\nlink](https://hidden.test).")).toBe("This is bold across lines and a link.");
    expect(markdownSearchText("\\*stars\\* \\[bracket\\] \\\\backslash C:\\Users\\dev")).toBe("*stars* [bracket] \\backslash C:\\Users\\dev");
    expect(markdownSearchText("Use `foo *bar* &amp;` and `` `nested` `` and ` a `")).toBe("Use foo *bar* &amp; and `nested` and a");
    expect(markdownSearchText("```ts\nconst a = *1*;\n// &amp;\n```\n\n~~~py\nx = 2\n~~~\n\n    indented()")).toBe("const a = *1*; // &amp; x = 2 indented()");
    expect(markdownSearchText("> ```\n> quotedCode()\n> ```\n>\n> > nested quote")).toBe("quotedCode() nested quote");
    expect(markdownSearchText("See [**bold** `code`](https://en.wikipedia.org/wiki/Foo_(bar) \"title\") and <https://auto.test> and <a@b.com>")).toBe("See bold code and https://auto.test and a@b.com");
    expect(markdownSearchText("See [docs][d] and [short][] and [missing][x] and [file].\n\n[d]: https://hidden.test\n[short]: https://s.test")).toBe("See docs and short and [missing][x] and [file].");
    expect(markdownSearchText("Before ![alt text](https://img.test/a.png) [![logo](logo.png) Home](https://home.test) after")).toBe("Before Home after");
    expect(markdownSearchText("| **H1** | `H2` |\n| :--- | ---: |\n| 1 \\| 2 | ~~y~~ |\n\nCol1 | Col2\n--- | ---\nv1 | v2")).toBe("H1 H2 1 | 2 y Col1 Col2 v1 v2");
    expect(markdownSearchText("- [x] done\n- [ ] todo\n1. first\n2) second")).toBe("done todo first second");
    expect(markdownSearchText("A &amp; B &lt;tag&gt; &quot;hi&quot; &#38; &#x26; &mdash; &unknown; <span>in</span> <!-- comment -->")).toBe("A & B <tag> \"hi\" & & — &unknown; in");
  });

  it("extracts Codex file citation labels in prose while keeping them raw in code and links", () => {
    expect(markdownSearchText('Check :codex-file-citation{path="/a/b/report_1.xlsx" sheet="Rev" range="C27" purpose="output"} now'))
      .toBe("Check report_1.xlsx · Rev!C27 now");
    expect(markdownSearchText('Open :codex-file-citation{path="https://docs.google.com/spreadsheets/d/123/edit" purpose="source"}'))
      .toBe("Open Google Sheets file");
    expect(markdownSearchText('`:codex-file-citation{path="/a/b/report.xlsx"}`'))
      .toBe(':codex-file-citation{path="/a/b/report.xlsx"}');
    expect(markdownSearchText('```\n:codex-file-citation{path="/a/b/report.xlsx"}\n```'))
      .toBe(':codex-file-citation{path="/a/b/report.xlsx"}');
    expect(markdownSearchText('[see :codex-file-citation{path="/a/b/report.xlsx"}](https://example.com)'))
      .toBe('see :codex-file-citation{path="/a/b/report.xlsx"}');
    expect(markdownSearchText("Bad :codex-file-citation{nope} text."))
      .toBe("Bad :codex-file-citation{nope} text.");
  });

  it("reuses per-item cached sections across live-turn updates without serving stale mutated text", () => {
    const prompt = { seq: 1, ts: "", text: "Investigate needle" };
    const settledText = { kind: "text" as const, key: "a1", seq: 2, text: "First **settled** block." };
    const settledReasoning = { kind: "reasoning" as const, key: "r1", seq: 3, text: "Thinking about needle" };
    const toolResult = { isError: false, text: "tool\noutput\nneedle" };
    const toolItem = {
      kind: "tool" as const,
      key: "c1",
      call: { callId: "c1", seq: 4, name: "Read", toolType: "file_read", input: {}, result: toolResult },
    };
    const index = createChatSearchIndex();

    const firstLiveTurn: Turn = {
      ...turn("live"),
      live: true,
      prompt,
      work: [settledText, settledReasoning, toolItem, { kind: "text", key: "a2", seq: 5, text: "Streaming **part 1**" }],
    };
    const before = index(transcript([firstLiveTurn]));

    // Simulate a live streaming update: new Turn object and cloned ToolCall, while prior immutable items keep identity.
    const nextLiveTurn: Turn = {
      ...turn("live"),
      live: true,
      prompt,
      work: [
        settledText,
        settledReasoning,
        { kind: "tool", key: "c1", call: { ...toolItem.call } },
        { kind: "text", key: "a2", seq: 5, text: "Streaming **part 1** and **part 2**" },
      ],
    };
    const after = index(transcript([nextLiveTurn]));

    expect(after[0]).toBe(before[0]); // prompt reused
    expect(after[1]).toBe(before[1]); // settled text block reused
    expect(after[2]).toBe(before[2]); // settled reasoning block reused
    expect(after[3].text).toBe(before[3].text); // tool result normalized text reused
    expect(after[4].text).toBe("Streaming part 1 and part 2");

    // In-place text mutation on a reused object still invalidates the cached entry.
    settledText.text = "Mutated **updated** block.";
    const mutated = index(transcript([{ ...nextLiveTurn }]));
    expect(mutated[1].text).toBe("Mutated updated block.");
  });

  it("handles adversarial Markdown inputs in linear time", () => {
    const nestedEmphasis = "*_".repeat(200) + "needle" + "_*".repeat(200);
    const unclosedBrackets = "[".repeat(500) + "needle" + "](https://x.test)".repeat(10);
    const increasingBackticks = Array.from({ length: 80 }, (_, i) => "`".repeat(i + 1) + " ").join("") + "needle";
    const hugeLine = ("alpha **beta** `gamma` [delta](https://hidden.test) ").repeat(1000) + "needle";
    const started = performance.now();
    for (const input of [nestedEmphasis, unclosedBrackets, increasingBackticks, hugeLine]) {
      const out = markdownSearchText(input);
      expect(out).toContain("needle");
    }
    expect(performance.now() - started).toBeLessThan(200);
  });
});
