import { describe, expect, it } from "vitest";
import { chunkStream, chunkStreamIncremental, type ChunkStreamState } from "@/lib/markdownChunks";

describe("chunkStream", () => {
  it("leaves short text whole", () => {
    expect(chunkStream("hello\n\nworld")).toEqual(["hello\n\nworld"]);
  });
  it("splits long text at paragraph breaks and keeps every character", () => {
    const para = "lorem ipsum dolor sit amet ".repeat(20) + "\n\n";
    const text = para.repeat(40);
    const chunks = chunkStream(text);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join("")).toBe(text);
    for (const c of chunks.slice(0, -1)) expect(c.endsWith("\n\n")).toBe(true);
  });
  it("splits completed paragraphs once text crosses ~1,500 chars (P-72)", () => {
    const p1 = "a".repeat(1600) + "\n\n";
    const p2 = "streaming tail";
    const chunks = chunkStream(p1 + p2);
    expect(chunks).toEqual([p1, p2]);
  });
  it("never splits inside a code fence", () => {
    const code = "```ts\n" + "const x = 1;\n".repeat(600) + "```\n\n";
    const text = "intro\n\n" + code + "after\n\n".repeat(400);
    const chunks = chunkStream(text);
    expect(chunks.join("")).toBe(text);
    for (const c of chunks) expect((c.match(/```/g) ?? []).length % 2).toBe(0);
  });
});

describe("chunkStreamIncremental", () => {
  it("reuses settled array references when no new chunk settles and short-circuits identical text", () => {
    const p1 = "a".repeat(1600) + "\n\n";
    const r1 = chunkStreamIncremental(p1 + "tail", null);
    expect(r1.chunks).toEqual([p1, "tail"]);

    const r2 = chunkStreamIncremental(p1 + "tail more", r1.state);
    expect(r2.chunks).toEqual([p1, "tail more"]);
    expect(r2.state.settled).toBe(r1.state.settled);

    const rSame = chunkStreamIncremental(p1 + "tail more", r2.state);
    expect(rSame.state).toBe(r2.state);
    expect(rSame.chunks).toBe(r2.chunks);
  });

  it("resumes from settled chunks when a trailing guard briefly trims the unsettled tail", () => {
    const p1 = "alpha ".repeat(280) + "\n\n";
    const tailOpen = "```ts\nconst x = 1;\n``";
    const r1 = chunkStreamIncremental(p1 + tailOpen, null);
    expect(r1.chunks).toEqual([p1, tailOpen]);

    // Simulate withholdPartialClosingFence trimming trailing backticks.
    const trimmed = p1 + "```ts\nconst x = 1;\n";
    const r2 = chunkStreamIncremental(trimmed, r1.state);
    expect(r2.chunks).toEqual(chunkStream(trimmed));
    expect(r2.state.settled).toBe(r1.state.settled);

    const closed = p1 + "```ts\nconst x = 1;\n```\n\nnext";
    const r3 = chunkStreamIncremental(closed, r2.state);
    expect(r3.chunks).toEqual(chunkStream(closed));
  });

  it("falls back to full re-chunking whenever an earlier prefix byte changes", () => {
    const p1 = "alpha ".repeat(280) + "\n\n";
    const p2 = "beta ".repeat(320) + "\n\n";
    const r1 = chunkStreamIncremental(p1 + p2 + "tail", null);
    expect(r1.chunks).toEqual([p1, p2, "tail"]);

    // Mutate byte 0.
    const editedStart = "X" + (p1 + p2 + "tail more").slice(1);
    const rStart = chunkStreamIncremental(editedStart, r1.state);
    expect(rStart.chunks).toEqual(chunkStream(editedStart));

    // Mutate a byte inside the second settled chunk (insert an unclosed code fence).
    const editedMid = p1 + "```ts\n" + p2 + "tail more";
    const rMid = chunkStreamIncremental(editedMid, r1.state);
    expect(rMid.chunks).toEqual(chunkStream(editedMid));
  });

  it("matches full-scan chunkStream across randomized chunk boundaries, split fences, triple newlines, tail shrinks, and prefix edits", () => {
    let seed = 0x51a7e3;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const fragments = [
      "lorem ipsum dolor sit amet ".repeat(12),
      "\n",
      "\n\n",
      "\n\n\n",
      "```ts\nconst a = 1;\n",
      "```\n\n",
      "`",
      "``",
      "line without paragraph break\n".repeat(40),
      "emoji 🚀👨‍👩‍👧‍👦🇺🇸 café\n\n",
    ];
    let full = "";
    while (full.length < 18000) {
      full += fragments[Math.floor(nextRand() * fragments.length)];
    }

    let state: ChunkStreamState | null = null;
    let pos = 0;
    let step = 0;
    while (pos < full.length) {
      step++;
      // Randomly test small boundaries (1..5 chars) to split ``` and \n\n frequently.
      const delta = nextRand() < 0.4 ? 1 + Math.floor(nextRand() * 5) : 10 + Math.floor(nextRand() * 400);
      pos = Math.min(full.length, pos + delta);
      let current = full.slice(0, pos);
      // Occasionally simulate a trailing guard withholding 1..6 chars.
      if (step % 17 === 0 && current.length > 20) {
        const shrunk = current.slice(0, current.length - (1 + Math.floor(nextRand() * 6)));
        const shrunkRes = chunkStreamIncremental(shrunk, state);
        expect(shrunkRes.chunks).toEqual(chunkStream(shrunk));
        state = shrunkRes.state;
      }
      // Occasionally verify non-monotonic prefix edit recovery.
      if (step % 41 === 0 && current.length > 50) {
        const editAt = Math.floor(nextRand() * (current.length - 10));
        const edited = current.slice(0, editAt) + (current[editAt] === "Z" ? "Q" : "Z") + current.slice(editAt + 1);
        const editRes = chunkStreamIncremental(edited, state);
        expect(editRes.chunks).toEqual(chunkStream(edited));
      }
      const res = chunkStreamIncremental(current, state);
      expect(res.chunks).toEqual(chunkStream(current));
      expect(res.openFence).toEqual(chunkStreamIncremental(current, null).openFence);
      state = res.state;
    }
  });

  it("detects top-level open backtick and tilde fences once the opening line newline completes", () => {
    const intro = "Here is the patch:\n\n";
    // Incomplete opening fence line (no newline yet) must NOT activate openFence.
    const rIncomplete = chunkStreamIncremental(`${intro}\`\`\`ts title="foo.ts"`, null);
    expect(rIncomplete.openFence).toBeNull();

    // Once the opening line newline arrives, openFence activates with language and proseBefore.
    const rOpen = chunkStreamIncremental(`${intro}\`\`\`ts title="foo.ts"\n`, rIncomplete.state);
    expect(rOpen.openFence).toEqual({
      language: "ts",
      code: "",
      fenceChar: "`",
      fenceLen: 3,
      fenceIndent: 0,
      fenceStart: intro.length,
      bodyStart: intro.length + '```ts title="foo.ts"\n'.length,
      proseBefore: intro,
    });

    // Appending code lines grows openFence.code without altering proseBefore.
    const rGrowing = chunkStreamIncremental(`${intro}\`\`\`ts title="foo.ts"\nconst x = 1;\nconst y = 2;`, rOpen.state);
    expect(rGrowing.openFence?.code).toBe("const x = 1;\nconst y = 2;");
    expect(rGrowing.openFence?.proseBefore).toBe(intro);

    // Tilde fences work identically and allow backticks in the info string per CommonMark.
    const rTilde = chunkStreamIncremental("Intro\n\n~~~diff `meta`\n-old\n+new\n", null);
    expect(rTilde.openFence).toMatchObject({
      language: "diff",
      code: "-old\n+new\n",
      fenceChar: "~",
      fenceLen: 3,
      fenceIndent: 0,
      proseBefore: "Intro\n\n",
    });

    // Backtick fences with a backtick in the info string are NOT valid CommonMark code fences.
    const rInvalidBacktickInfo = chunkStreamIncremental("```ts`bad\nconst x = 1;\n", null);
    expect(rInvalidBacktickInfo.openFence).toBeNull();
  });

  it("keeps settled prose before a long open fence and strips leading indent on indented top-level fences", () => {
    const settledProse = "paragraph ".repeat(170) + "\n\n";
    const r1 = chunkStreamIncremental(`${settledProse}\`\`\`mermaid\ngraph TD\n  A-->B\n`, null);
    expect(r1.chunks).toEqual([settledProse, "```mermaid\ngraph TD\n  A-->B\n"]);
    expect(r1.openFence).toMatchObject({
      language: "mermaid",
      code: "graph TD\n  A-->B\n",
      proseBefore: "",
      fenceStart: settledProse.length,
    });

    // Indented top-level fence (0-3 spaces) strips up to fenceIndent leading spaces per line.
    const rIndented = chunkStreamIncremental("   ```ts\n   const a = 1;\n  const b = 2;\n    const c = 3;\n", null);
    expect(rIndented.openFence).toMatchObject({
      language: "ts",
      fenceIndent: 3,
      code: "const a = 1;\nconst b = 2;\n const c = 3;\n",
    });

    // 4 leading spaces or a leading tab is an indented code block, NOT a fenced code block.
    expect(chunkStreamIncremental("    ```ts\n    const x = 1;\n", null).openFence).toBeNull();
    expect(chunkStreamIncremental("\t```ts\n\tconst x = 1;\n", null).openFence).toBeNull();
  });

  it("handles nested 4-backtick outer fences and tilde/backtick mismatches", () => {
    const outer = "````markdown\n```ts\nconst inner = 1;\n```\n";
    const r1 = chunkStreamIncremental(outer, null);
    expect(r1.openFence).toMatchObject({
      language: "markdown",
      fenceChar: "`",
      fenceLen: 4,
      code: "```ts\nconst inner = 1;\n```\n",
    });

    // A 3-backtick closing line or a closing line with trailing text does not close a 4-backtick fence.
    const rStillOpen = chunkStreamIncremental(`${outer}\`\`\`\`not-closing\n`, r1.state);
    expect(rStillOpen.openFence?.fenceLen).toBe(4);
    expect(rStillOpen.openFence?.code).toBe("```ts\nconst inner = 1;\n```\n````not-closing\n");

    // Matching >= 4 backticks with only trailing whitespace closes it cleanly.
    const rClosed = chunkStreamIncremental(`${outer}\`\`\`\`not-closing\n\`\`\`\`\`   \n`, rStillOpen.state);
    expect(rClosed.openFence).toBeNull();

    // Backticks inside a tilde fence never close it.
    const rTildeNested = chunkStreamIncremental("~~~\n```ts\nconst x = 1;\n```\n", null);
    expect(rTildeNested.openFence).toMatchObject({
      fenceChar: "~",
      fenceLen: 3,
      code: "```ts\nconst x = 1;\n```\n",
    });
  });

  it("keeps fences inside blockquotes and indented list items in the Markdown parser", () => {
    // Blockquote fence is not a top-level fence.
    expect(chunkStreamIncremental("> ```ts\n> const x = 1;\n", null).openFence).toBeNull();

    // Indented fences inside unordered and ordered list items (tight or loose) stay out of openFence.
    expect(chunkStreamIncremental("- item\n  ```ts\n  const x = 1;\n", null).openFence).toBeNull();
    expect(chunkStreamIncremental("- item\n\n  ```ts\n  const x = 1;\n", null).openFence).toBeNull();
    expect(chunkStreamIncremental("1. item\n   ```ts\n   const x = 1;\n", null).openFence).toBeNull();
    expect(chunkStreamIncremental("- ```ts\n  const x = 1;\n", null).openFence).toBeNull();

    // A fence at column 0 interrupts a list or blockquote and IS top-level per CommonMark.
    expect(chunkStreamIncremental("- item\n```ts\nconst x = 1;\n", null).openFence).toMatchObject({
      language: "ts",
      code: "const x = 1;\n",
      proseBefore: "- item\n",
    });
    expect(chunkStreamIncremental("> quote\n```ts\nconst x = 1;\n", null).openFence).toMatchObject({
      language: "ts",
      code: "const x = 1;\n",
      proseBefore: "> quote\n",
    });

    // A list-indented fence over 1500 chars with blank lines still never splits mid-fence.
    const listFence = "- item\n  ```ts\n" + "  const x = 1;\n\n".repeat(150) + "  ```\n\nafter\n";
    const chunks = chunkStream(listFence);
    expect(chunks.join("")).toBe(listFence);
    for (const c of chunks) expect((c.match(/```/g) ?? []).length % 2).toBe(0);
  });

  it("transitions cleanly across closing fence arrival and false-closing continuations", () => {
    const body = "```ts\nconst x = 1;\n";
    const rOpen = chunkStreamIncremental(body, null);
    expect(rOpen.openFence?.code).toBe("const x = 1;\n");

    // Partial closing fence (` or ``) remains open.
    const rPartial = chunkStreamIncremental(`${body}\`\``, rOpen.state);
    expect(rPartial.openFence?.code).toBe("const x = 1;\n``");

    // Complete closing fence at EOF (before trailing \n) closes openFence immediately.
    const rClosedEof = chunkStreamIncremental(`${body}\`\`\``, rPartial.state);
    expect(rClosedEof.openFence).toBeNull();

    // If the next byte turns it into ```ts (not a closing fence), it stays open and matches full-scan.
    const rNotClosing = chunkStreamIncremental(`${body}\`\`\`ts\n`, rClosedEof.state);
    expect(rNotClosing.openFence).toEqual(chunkStreamIncremental(`${body}\`\`\`ts\n`, null).openFence);
    expect(rNotClosing.openFence?.code).toBe("const x = 1;\n```ts\n");

    // Final closing fence with newline closes it permanently.
    const finalText = `${body}\`\`\`ts\n\`\`\`\n`;
    const rFinal = chunkStreamIncremental(finalText, rNotClosing.state);
    expect(rFinal.openFence).toBeNull();
    expect(rFinal.chunks).toEqual(chunkStream(finalText));
  });

  it("matches full-scan openFence and chunks byte-by-byte across mixed fences, lists, and blockquotes", () => {
    const doc = [
      "Intro paragraph before code.\n\n",
      "```ts title=\"demo.ts\"\n",
      "const a = 1;\n",
      "const b = 2;\n",
      "```\n\n",
      "- list item\n",
      "  ```js\n",
      "  const insideList = true;\n",
      "  ```\n\n",
      "> ```py\n",
      "> x = 1\n",
      "> ```\n\n",
      "````md\n",
      "```ts\n",
      "const nested = 1;\n",
      "```\n",
      "````\n\n",
      "~~~diff\n",
      "-a\n",
      "+b\n",
      "~~~\n",
    ].join("");

    let state: ChunkStreamState | null = null;
    for (let len = 1; len <= doc.length; len++) {
      const slice = doc.slice(0, len);
      const inc = chunkStreamIncremental(slice, state);
      const full = chunkStreamIncremental(slice, null);
      expect(inc.chunks).toEqual(full.chunks);
      expect(inc.openFence).toEqual(full.openFence);
      state = inc.state;
    }
  });
});
