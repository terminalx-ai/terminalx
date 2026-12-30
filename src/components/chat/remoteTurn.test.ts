import { describe, expect, it } from "vitest";
import type { Turn } from "@/lib/transcript";
import { sanitizeRemoteTurn } from "./remoteTurn";

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    key: "turn-1",
    seq: 1,
    ts: "2026-12-01T10:00:00Z",
    prompt: {
      text: "Inspect spec",
      ts: "2026-12-01T10:00:00Z",
      seq: 1,
      files: [{ path: "/remote/vm/spec.md", name: "spec.md", size: 512 }],
      images: [
        { url: "/remote/vm/screenshot.png", name: "screenshot.png" },
        { url: "data:image/png;base64,AAAA", name: "inline.png" },
      ],
    },
    work: [
      {
        kind: "queued",
        key: "q-1",
        seq: 2,
        text: "Follow up",
        files: [{ path: "/remote/vm/notes.txt", name: "notes.txt", size: 64 }],
      },
    ],
    toolCount: 0,
    editedFiles: 0,
    live: false,
    ...overrides,
  };
}

describe("sanitizeRemoteTurn", () => {
  it("strips local remote-host file paths and non-loadable image URLs while keeping loadable media", () => {
    const raw = makeTurn();
    const sanitized = sanitizeRemoteTurn(raw);
    expect(sanitized).not.toBe(raw);
    expect(sanitized.prompt?.files).toEqual([{ name: "spec.md", size: 512, path: "" }]);
    expect(sanitized.prompt?.images).toEqual([{ url: "data:image/png;base64,AAAA", name: "inline.png" }]);
    expect(sanitized.work[0]).toMatchObject({
      kind: "queued",
      files: [{ name: "notes.txt", size: 64, path: "" }],
    });
  });

  it("returns the exact same cached turn reference across repeated calls for the same immutable turn", () => {
    const rawWithAttachments = makeTurn();
    const first = sanitizeRemoteTurn(rawWithAttachments);
    const second = sanitizeRemoteTurn(rawWithAttachments);
    expect(second).toBe(first);

    const rawClean = makeTurn({
      key: "turn-2",
      prompt: { text: "Plain prompt", ts: "2026-12-01T10:01:00Z", seq: 3 },
      work: [],
    });
    expect(sanitizeRemoteTurn(rawClean)).toBe(rawClean);
    expect(sanitizeRemoteTurn(rawClean)).toBe(rawClean);

    // A new turn snapshot produces a fresh sanitized turn rather than reusing an older snapshot.
    const nextSnapshot = { ...rawWithAttachments };
    const nextSanitized = sanitizeRemoteTurn(nextSnapshot);
    expect(nextSanitized).not.toBe(first);
    expect(sanitizeRemoteTurn(nextSnapshot)).toBe(nextSanitized);
  });
});
