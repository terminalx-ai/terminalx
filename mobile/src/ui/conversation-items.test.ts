import { describe, expect, it } from "vitest";
import type { Turn } from "@terminalx/portable/transcript";
import type { ChatNote } from "@mobile/data/host-api";
import { conversationItems } from "./conversation-items";

const ts = "2026-10-20T10:00:00.000Z";
const at = Date.parse(ts);
const turn = (text: string, author?: { userId: string; displayName: string }): Turn => ({ key: "t5", seq: 5, ts, prompt: { text, author, ts, seq: 5 }, work: [], toolCount: 0, editedFiles: 0, live: false });
const note = (body: string, createdAt: number, extra: Partial<ChatNote> = {}): ChatNote => ({ id: "n", body, createdAt, author: { userId: "me", displayName: "Paresh" }, ...extra });
const kinds = (turns: Turn[], notes: ChatNote[], tabId = "claude") => conversationItems(turns, notes, tabId).map((item) => item.kind);

describe("one row per message sent to the agent (#541)", () => {
  it("leaves out a note promoted to this tab, however long before its prompt it was saved", () => {
    const promoted = note("Ship it", at - 86_400_000, { promotedTo: [{ tabId: "claude", seq: 5 }] });
    expect(conversationItems([turn("Ship it")], [promoted], "claude")).toEqual([expect.objectContaining({ kind: "turn", row: expect.objectContaining({ kind: "prompt", text: "Ship it" }) })]);
    expect(kinds([turn("codex transcript")], [promoted], "codex")).toEqual(["note", "turn"]);
  });

  it("leaves out an unrecorded note an older phone saved moments before the same prompt", () => {
    for (const before of [0, 1_200, 30_000]) expect(kinds([turn("Ship it")], [note("Ship it", at - before)])).toEqual(["turn"]);
    expect(kinds([turn("  Ship it\n")], [note("Ship it", at - 500)])).toEqual(["turn"]);
  });

  it("keeps a note that does not match a prompt sent just after it", () => {
    expect(kinds([turn("Ship it")], [note("Ship it", at - 30_001)])).toEqual(["note", "turn"]);
    expect(kinds([turn("Ship it")], [note("Ship it", at + 1)])).toEqual(["turn", "note"]);
    expect(kinds([turn("Ship it now")], [note("Ship it", at - 500)])).toEqual(["note", "turn"]);
    expect(kinds([turn("Ship it", { userId: "someone-else", displayName: "Sam" })], [note("Ship it", at - 500)])).toEqual(["note", "turn"]);
    expect(kinds([turn("Ship it", { userId: "me", displayName: "Paresh" })], [note("Ship it", at - 500)])).toEqual(["turn"]);
  });

  it("matches a message still queued inside a running turn", () => {
    const running: Turn = { ...turn("Earlier prompt"), ts: new Date(at - 60_000).toISOString(), prompt: undefined, work: [{ kind: "queued", text: "Then this", key: "q9", seq: 9, ts }] };
    expect(kinds([running], [note("Then this", at - 800)])).toEqual(["turn"]);
  });

  it("matches a message the agent took mid-turn (#551)", () => {
    const running: Turn = { ...turn("Earlier prompt"), ts: new Date(at - 60_000).toISOString(), prompt: undefined, work: [{ kind: "message", text: "Then this", key: "m9", seq: 9, ts }] };
    expect(kinds([running], [note("Then this", at - 800)])).toEqual(["turn"]);
  });
});

it("keeps one native board action with the last related update and hides old launch instructions", () => {
  const link = "[Open swarm](terminalx://swarm/swarm-42)";
  const launch = turn(`You are @coordinator for swarm swarm-42 (Example). ${link}\n\nGoal: Review work\nAlso check backups\n\nVerify the restore.\n\nLaunch configuration:\n- Target worker count: 2\n\nCoordinator policy:\n6. ${link}`);
  launch.work = [{ kind: "text", key: "a6", seq: 6, text: `One. ${link}\n\nTwo. ${link}` }];
  const followUp = { ...turn("Continue"), key: "t7", work: [{ kind: "text" as const, key: "a8", seq: 8, text: `Done. ${link}` }] };
  const rows = conversationItems([launch, followUp, { ...turn("Another topic"), key: "t9" }], [], "t");
  expect(rows.filter((item) => item.kind === "swarm")).toEqual([{ kind: "swarm", key: "swarm:swarm-42", swarmId: "swarm-42" }]);
  expect(rows.at(-2)?.kind).toBe("swarm");
  expect(rows[0]).toMatchObject({ row: { text: "Review work\nAlso check backups\n\nVerify the restore." } });
  expect(JSON.stringify(rows)).not.toContain("terminalx://swarm/");
  expect(launch.prompt?.text).toContain(link);
});

describe("streaming fast path and cache isolation", () => {
  it("preserves exact item order and object identity for committed turns during streaming with notes = []", () => {
    const t1: Turn = { ...turn("First prompt"), key: "t1", seq: 1, ts: "2026-10-20T10:00:00.000Z", work: [{ kind: "text", key: "a1", seq: 2, text: "First answer" }] };
    const t2: Turn = { ...turn("Second prompt"), key: "t2", seq: 3, ts: "2026-10-20T10:01:00.000Z", work: [{ kind: "text", key: "a2", seq: 4, text: "Second answer" }] };
    const t3Tick1: Turn = { ...turn("Third prompt"), key: "t3", seq: 5, ts: "2026-10-20T10:02:00.000Z", live: true, work: [{ kind: "text", key: "a3", seq: 6, text: "Streaming..." }] };
    const t3Tick2: Turn = { ...t3Tick1, work: [{ kind: "text", key: "a3", seq: 6, text: "Streaming... more tokens" }] };
    const t4: Turn = { ...turn("Fourth prompt"), key: "t4", seq: 7, ts: "2026-10-20T10:03:00.000Z", live: true, work: [] };

    const first = conversationItems([t1, t2, t3Tick1], [], "claude");
    // Caller mutating the returned array must never corrupt the internal prefix cache.
    first.push({ key: "mutated", kind: "swarm", swarmId: "bad" });

    const second = conversationItems([t1, t2, t3Tick2], [], "claude");
    expect(second.some((item) => item.key === "mutated")).toBe(false);
    // Committed turns keep identical ConversationItem references for FlatList cell bailout.
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);
    expect(second[3]).toBe(first[3]);
    expect(second.at(-1)).toMatchObject({ kind: "turn", row: { kind: "markdown", token: { raw: "Streaming... more tokens" } } });

    // Appending a new turn advances the finalized prefix cleanly.
    const third = conversationItems([t1, t2, t3Tick2, t4], [], "claude");
    expect(third.slice(0, second.length)).toEqual(second);
    expect(third.at(-1)).toMatchObject({ kind: "turn", row: { kind: "prompt", text: "Fourth prompt" } });
  });

  it("interleaves worktree notes in chronological order identically to the no-notes fast path for turns", () => {
    const t1: Turn = { ...turn("First"), key: "t1", seq: 1, ts: "2026-10-20T10:00:00.000Z" };
    const t2: Turn = { ...turn("Second"), key: "t2", seq: 2, ts: "2026-10-20T10:02:00.000Z" };
    const middleNote = note("Midway note", Date.parse("2026-10-20T10:01:00.000Z"), { id: "mid" });
    const promotedNote = note("First", Date.parse("2026-10-20T09:59:55.000Z"), { id: "promo", promotedTo: [{ tabId: "claude", seq: 1 }] });

    const withoutNotes = conversationItems([t1, t2], [], "claude");
    const withPromotedOnly = conversationItems([t1, t2], [promotedNote], "claude");
    expect(withPromotedOnly).toEqual(withoutNotes);

    const interleaved = conversationItems([t1, t2], [middleNote], "claude");
    expect(interleaved.map((item) => item.kind)).toEqual(["turn", "note", "turn"]);
    expect(interleaved[0]).toEqual(withoutNotes[0]);
    expect(interleaved[2]).toEqual(withoutNotes[1]);
  });
});
