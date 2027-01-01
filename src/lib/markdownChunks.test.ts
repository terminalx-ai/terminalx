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
      state = res.state;
    }
  });
});
