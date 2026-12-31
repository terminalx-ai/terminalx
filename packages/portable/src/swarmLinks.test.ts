import { describe, expect, it } from "vitest";
import { latestSwarmLink, streamedSwarmId, swarmUpdate } from "./swarmLinks";
import type { Turn } from "./transcript";

const link = "[Open Swarm](terminalx://swarm/swarm-42)";
const turn = (seq: number, text: string): Turn => ({
  key: String(seq), seq, ts: "", prompt: { text, seq, ts: "" }, agent: "codex",
  work: [], live: false, toolCount: 0, editedFiles: 0,
});

describe("the conversation's board action", () => {
  it("follows a steering message through completion and stays there for later unrelated chat", () => {
    const launch = turn(1, "You are `@coordinator` for swarm `swarm-42` (Review).");
    launch.completed = { status: "aborted", ts: "" };
    const follow = turn(2, "Also check mobile");
    const running = { ...follow, live: true };
    expect(latestSwarmLink([launch, running])).toEqual({ turn: running, id: "swarm-42" });
    follow.completed = { status: "ok", ts: "" };
    const other = turn(3, "A new question");
    expect(latestSwarmLink([launch, follow, other])).toEqual({ turn: follow, id: "swarm-42" });
    const next = turn(4, "You are @coordinator for swarm swarm-99 (Next).");
    expect(latestSwarmLink([launch, follow, other, next])).toEqual({ turn: next, id: "swarm-99" });
  });

  it("resolves grouped tools and follows subsequent board calls without an explicit ID", () => {
    const start = turn(1, "Review");
    const call = { name: "mcp__terminalx__read_board", callId: "c1", toolType: "other", input: {}, seq: 2 };
    start.work = [{ kind: "tool_group", key: "tools", name: "read_board", calls: [{ ...call, result: { text: '{"swarmId":"swarm-42"}', isError: false } }] }];
    const resumed = turn(3, "Continue");
    resumed.work = [{ kind: "tool", key: "read", call }];
    expect(latestSwarmLink([start, resumed])).toEqual({ turn: resumed, id: "swarm-42" });
    expect(latestSwarmLink([turn(4, link)])).toBeUndefined();
  });

  it("removes only the generated assistant action and ignores example code and thinking", () => {
    const examples = `[Review](terminalx://swarm/other)\n\n\`use ${link} here\`\n\n~~~md\n${link}\n~~~`;
    expect(swarmUpdate(examples)).toEqual({ text: examples });
    expect(swarmUpdate(`    ${link}`)).toEqual({ text: `    ${link}` });
    expect(swarmUpdate(`Done ${link}.`)).toEqual({ text: "Done.", id: "swarm-42" });
    expect(swarmUpdate(`First ${link}\n\nSecond ${link}`)).toEqual({ text: "First\n\nSecond", id: "swarm-42" });
    expect(streamedSwarmId([{ kind: "thinking", text: link }])).toBeUndefined();
    expect(streamedSwarmId([{ kind: "text", text: link }])).toBe("swarm-42");
  });

  it("matches full line-split swarmUpdate across long incremental streams, fences, mixed case, CRLF, and prefix edits", () => {
    const referenceSwarmUpdate = (text: string): { text: string; id?: string } => {
      if (!text.includes("terminalx://swarm/")) return { text };
      let id: string | undefined;
      let fence = "";
      const lines = text.split("\n").map((line) => {
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (marker && !fence) fence = marker;
        else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = "";
        if (fence || marker || /^(?: {4}|\t)/.test(line)) return line;
        return line.replace(/`+[^`]*`+|(?:^|[ \t])\[Open Swarm\]\(terminalx:\/\/swarm\/([\w.-]+)\)(?=[\s.,!?;:…]|$)/gi, (match, board?: string) => {
          if (!board) return match;
          id = board;
          return "";
        });
      });
      return id ? { text: lines.join("\n").trimEnd(), id } : { text };
    };

    const body =
      `${"Paragraph with https://example.com/a and code.\n```ts\nconst url = 'terminalx://swarm/ignored';\n```\n\n".repeat(60)}` +
      `Update [Open Swarm](TERMINALX://SWARM/upper-1).\n` +
      `    ${link}\n` +
      `\`${link}\`\n` +
      `~~~md\n${link}\n~~~\n\n` +
      `Final status ${link}   \n\n`;

    // Stream past the 4 KB cache threshold across partial link completions.
    for (let end = 4000; end <= body.length; end += 5) {
      const slice = body.slice(0, end);
      expect(swarmUpdate(slice)).toEqual(referenceSwarmUpdate(slice));
    }

    // Swarm link at byte 0 followed by >5 KB of prose and trailing whitespace.
    const prefixStream = `${link}\n\n${"line\r\n".repeat(900)}   `;
    for (let end = 4090; end <= prefixStream.length; end += 43) {
      const slice = prefixStream.slice(0, end);
      expect(swarmUpdate(slice)).toEqual(referenceSwarmUpdate(slice));
    }

    // Non-monotonic prefix edit invalidates the cache safely.
    const clean = `${"prose line\n".repeat(500)}done`;
    expect(swarmUpdate(clean)).toEqual(referenceSwarmUpdate(clean));
    const edited = `Start ${link}.\n${clean}`;
    expect(swarmUpdate(edited)).toEqual(referenceSwarmUpdate(edited));
  });
});
