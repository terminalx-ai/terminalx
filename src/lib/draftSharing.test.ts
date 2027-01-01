import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Separate module instances stand in for separate windows. Only the event bus and the disk are shared, as in the app.
const app = vi.hoisted(() => ({
  listeners: new Set<{ event: string; hear: (event: { payload: unknown }) => void }>(),
  disk: {} as Record<string, string>,
  /** Holds a read of the disk until it is let go. */
  reading: null as Promise<void> | null,
  /** Holds a save until it is let go. */
  writing: null as Promise<void> | null,
  sent: [] as unknown[],
  /** Holds the answers to a window that asked until it is let go. */
  answering: null as Promise<void> | null,
  /** Holds what is said now until it is let go. */
  saying: null as Promise<void> | null,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: { tabId: string; text: string }) => {
    if (command === "composer_drafts_load") {
      const read = { ...app.disk };
      await app.reading;
      return read;
    }
    // The app keeps nothing there of a chat this computer's list does not have.
    if (command === "composer_draft_save") await app.writing;
    if (command === "composer_draft_save" && !args.tabId.startsWith("cloud")) {
      if (args.text) app.disk[args.tabId] = args.text;
      else delete app.disk[args.tabId];
    }
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async (event: string, payload: unknown) => {
    app.sent.push(payload);
    await app.saying;
    if ((payload as { to?: string }).to) await app.answering;
    for (const one of [...app.listeners]) if (one.event === event) one.hear({ payload: structuredClone(payload) });
  }),
  listen: vi.fn(async (event: string, hear: (event: { payload: unknown }) => void) => {
    const one = { event, hear };
    app.listeners.add(one);
    return () => app.listeners.delete(one);
  }),
}));

/** A window's own list of this computer's chats. */
function listOfChats() {
  const listed = (...tabIds: string[]) => [{ tabs: tabIds.map((id) => ({ id })) }];
  let state = { loaded: true, sessions: listed("chat", "other") };
  const followers = new Set<() => void>();
  const set = (next: typeof state) => { state = next; followers.forEach((follower) => follower()); };
  return {
    store: { getSessionStore: () => state, subscribeSessionStore: (follower: () => void) => { followers.add(follower); return () => followers.delete(follower); } },
    lists: (...tabIds: string[]) => set({ loaded: true, sessions: listed(...tabIds) }),
    unread: () => set({ loaded: false, sessions: [] }),
  };
}

async function windowOpens() {
  vi.resetModules();
  const { store, lists, unread } = listOfChats();
  vi.doMock("./sessions", () => store);
  const drafts = await import("./drafts");
  const { startDraftPersistence } = await import("./draftPersistence");
  const before = new Set(app.listeners);
  const opened = startDraftPersistence();
  const own = [...app.listeners].filter((one) => !before.has(one));
  return { ...drafts, lists, unread, opened, closes: () => own.forEach((one) => app.listeners.delete(one)), types: (text: string, tabId = "chat") => drafts.setDraft(tabId, text), shows: (tabId = "chat") => drafts.getDraft(tabId) };
}
async function twoWindows() {
  const main = await windowOpens();
  await main.opened;
  const second = await windowOpens();
  await second.opened;
  await rests();
  return { main, second };
}
/** The typing rests long enough for the other window to be told. */
const rests = () => vi.advanceTimersByTimeAsync(500);

beforeEach(() => {
  vi.useFakeTimers();
  app.listeners.clear();
  app.disk = {};
  app.reading = null;
  app.writing = null;
  app.sent = [];
  app.answering = null;
  app.saying = null;
});
afterEach(() => vi.useRealTimers());

describe("one chat open in two windows", () => {
  it("shows in the other window what is typed in one, back and forth", async () => {
    const { main, second } = await twoWindows();
    main.types("Round the");
    await rests();
    expect(second.shows()).toBe("Round the");
    second.types("Round the prices");
    await rests();
    expect(main.shows()).toBe("Round the prices");
    expect(app.disk).toEqual({ chat: "Round the prices" });
  });

  it("takes a message that was sent out of the other window at once, so it is not sent a second time", async () => {
    const { main, second } = await twoWindows();
    main.types("Ship it");
    await rests();
    expect(second.shows()).toBe("Ship it");
    main.types("");
    await vi.advanceTimersByTimeAsync(0);
    expect(second.shows()).toBe("");
  });

  it("brings a message that could not be sent back in both", async () => {
    const { main, second } = await twoWindows();
    main.types("Ship it");
    await rests();
    main.types("");
    main.types("Ship it");
    await rests();
    expect(second.shows()).toBe("Ship it");
  });

  it("never touches a different text, typed at the same moment or before", async () => {
    const { main, second } = await twoWindows();
    main.types("From the one");
    second.types("From the other");
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["From the one", "From the other"]);
    main.types("From the one, and more");
    await rests();
    main.types("");
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["", "From the other"]);
  });

  it("follows again once both are empty", async () => {
    const { main, second } = await twoWindows();
    main.types("One");
    second.types("Other");
    await rests();
    main.types("");
    second.types("");
    await rests();
    main.types("Together again");
    await rests();
    expect(second.shows()).toBe("Together again");
  });

  it("keeps what was typed here in the moment before the other window's text came", async () => {
    const { main, second } = await twoWindows();
    main.types("Draft");
    await rests();
    main.types("Draft one");
    await vi.advanceTimersByTimeAsync(390);
    second.types("Draft two");
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["Draft one", "Draft two"]);
  });
});

describe("a window that opens while the chat is written in another", () => {
  it("shows what stands there now, not what the disk had", async () => {
    const main = await windowOpens();
    await main.opened;
    main.types("Half a sen");
    await rests();
    main.types("Half a sentence, and");
    const second = await windowOpens();
    await second.opened;
    // It asks nobody: the words come with the save that follows the typing.
    await rests();
    expect(second.shows()).toBe("Half a sentence, and");
    main.types("Half a sentence, and the rest");
    await rests();
    expect(second.shows()).toBe("Half a sentence, and the rest");
  });

  it("does not bring back a message that was sent while it read the disk", async () => {
    const main = await windowOpens();
    await main.opened;
    main.types("Ship it");
    await rests();
    let read = () => {};
    app.reading = new Promise((done) => { read = done; });
    const second = await windowOpens();
    await vi.advanceTimersByTimeAsync(0);
    main.types("");
    await vi.advanceTimersByTimeAsync(0);
    read();
    await second.opened;
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["", ""]);
  });

  it("keeps what was typed in it before the other window answered", async () => {
    const main = await windowOpens();
    await main.opened;
    main.types("In main");
    await rests();
    const second = await windowOpens();
    second.types("Typed at once");
    await second.opened;
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["In main", "Typed at once"]);
  });
});

describe("a window that is opened again, while the other holds a different text", () => {
  /** Two different texts, the second window's saved last; then it is closed. */
  async function apart(sent: boolean) {
    const { main, second } = await twoWindows();
    main.types("From the one");
    second.types("From the other");
    await rests();
    if (sent) main.types("");
    second.types("From the other, to the end");
    await rests();
    second.closes();
    expect(app.disk).toEqual({ chat: "From the other, to the end" });
    return main;
  }

  it.each([["kept", false], ["sent", true]] as const)("shows its own text again when the other one was %s", async (_, sent) => {
    const main = await apart(sent);
    const again = await windowOpens();
    await again.opened;
    await rests();
    expect(again.shows()).toBe("From the other, to the end");
    expect(main.shows()).toBe(sent ? "" : "From the one");
    expect(app.disk).toEqual({ chat: "From the other, to the end" });
  });

  it("shows what the other window wrote since, which is the one saved last", async () => {
    const main = await apart(false);
    main.types("From the one, and more");
    await rests();
    main.types("From the one, and more still");
    const again = await windowOpens();
    await again.opened;
    await rests();
    expect(again.shows()).toBe("From the one, and more still");
  });

  it("shows the other window's text once its own was sent", async () => {
    const { main, second } = await twoWindows();
    main.types("From the one");
    second.types("From the other");
    await rests();
    second.types("");
    await rests();
    second.closes();
    const again = await windowOpens();
    await again.opened;
    await rests();
    expect([main.shows(), again.shows()]).toEqual(["From the one", "From the one"]);
  });
});

describe("with a third window that only looks on", () => {
  it("does not put another's text in the place of the one saved last, when a window is opened again", async () => {
    const { main, second } = await twoWindows();
    const third = await windowOpens();
    await third.opened;
    // A chat just made. Two windows write different texts in it, and the third learns of it only then.
    for (const one of [main, second]) one.lists("chat", "other", "new");
    second.types("Mine in W", "new");
    main.types("Mine in M", "new");
    await rests();
    // What is said to the third alone is on its way while the second writes on.
    let arrive = () => {};
    app.answering = new Promise((done) => { arrive = done; });
    third.lists("chat", "other", "new");
    await vi.advanceTimersByTimeAsync(0);
    second.types("Mine in W last", "new");
    await rests();
    arrive();
    await rests();
    expect(app.disk.new).toBe("Mine in W last");

    second.closes();
    const again = await windowOpens();
    again.lists("chat", "other", "new");
    await again.opened;
    await rests();
    expect([main.shows("new"), again.shows("new")]).toEqual(["Mine in M", "Mine in W last"]);
    expect(app.disk.new).toBe("Mine in W last");
  });
});

describe("a chat that this computer's list does not have", () => {
  const CLOUD = "cloud-chat";

  it("keeps its text in its window: typed, sent, and when another window opens", async () => {
    const { main, second } = await twoWindows();
    main.types("Here", "chat");
    main.types("In the cloud", CLOUD);
    main.types("A comment", "issue\nacme/shop#1");
    await rests();
    main.types("In the cloud, and more", CLOUD);
    window.dispatchEvent(new Event("blur"));
    const third = await windowOpens();
    await third.opened;
    await rests();
    main.types("", CLOUD);
    await rests();
    expect(JSON.stringify(app.sent)).not.toContain("cloud");
    expect(JSON.stringify(app.sent)).not.toContain("comment");
    for (const other of [second, third]) {
      expect(other.shows(CLOUD)).toBe("");
      expect(other.shows(), "a chat on this computer follows").toBe("Here");
    }
  });

  it("is not taken from another window, nor remembered", async () => {
    const { main, second } = await twoWindows();
    main.lists("chat", "other", CLOUD);
    main.types("Whose is this?", CLOUD);
    await rests();
    expect(second.shows(CLOUD)).toBe("");
    second.setDraft(CLOUD, "Its own", "kept");
    await rests();
    expect(second.shows(CLOUD)).toBe("Its own");
  });
});

describe("a chat that was just made", () => {
  it("is told of once the list has it", async () => {
    const { main, second } = await twoWindows();
    second.lists("chat", "other", "new");
    main.types("Typed early", "new");
    await rests();
    expect(second.shows("new")).toBe("");
    main.lists("chat", "other", "new");
    await rests();
    expect(second.shows("new")).toBe("Typed early");
    main.types("Typed early, and on", "new");
    await rests();
    expect(second.shows("new")).toBe("Typed early, and on");
  });

  it("does not bring back what was typed before its list had the chat, and sent from another window since", async () => {
    const { main } = await twoWindows();
    main.types("Typed early", "new");
    await rests();
    const other = await windowOpens();
    other.lists("chat", "other", "new");
    await other.opened;
    expect(other.shows("new")).toBe("Typed early");
    other.types("", "new");
    await rests();
    main.lists("chat", "other", "new");
    await rests();
    expect([main.shows("new"), other.shows("new")]).toEqual(["", ""]);
  });

  it("still tells what was sent before its list was read, though another window's text was sent meanwhile", async () => {
    const { main, second } = await twoWindows();
    second.types("From the other");
    main.types("Ship it");
    await rests();
    main.types("Ship it, please");
    await rests();
    const third = await windowOpens();
    third.unread();
    await third.opened;
    expect(third.shows()).toBe("Ship it, please");
    third.types("");
    second.types("");
    await rests();
    third.lists("chat", "other");
    await rests();
    expect([main.shows(), second.shows(), third.shows()]).toEqual(["", "", ""]);
    expect(app.disk).toEqual({});
  });

  it("shows what was typed elsewhere once its own list has it", async () => {
    const { main, second } = await twoWindows();
    main.lists("chat", "other", "new");
    main.types("Typed early", "new");
    await rests();
    app.sent = [];
    second.lists("chat", "other");
    await rests();
    expect(app.sent, "another change of the list says nothing").toEqual([]);
    second.lists("chat", "other", "new");
    await rests();
    expect(second.shows("new")).toBe("Typed early");
  });

  it.each([
    ["a sent message stays sent", ""],
    ["a text typed on stays", "Ship it, and the docs"],
  ])("does not stir the other chats when it is asked for: %s", async (_, next) => {
    const { main, second } = await twoWindows();
    main.types("Ship it");
    await rests();
    main.lists("chat", "other", "new");
    main.types("Typed early", "new");
    await rests();

    let answer = () => {};
    app.answering = new Promise((done) => { answer = done; });
    second.lists("chat", "other", "new");
    await vi.advanceTimersByTimeAsync(0);
    // The answer is on its way.
    second.types(next);
    window.dispatchEvent(new Event("blur"));
    answer();
    await rests();
    expect([main.shows(), second.shows()]).toEqual([next, next]);
    expect(second.shows("new")).toBe("Typed early");
    expect(app.disk.chat ?? "").toBe(next);
  });

  it("is taken from a window that knows it while this one has not read its list yet", async () => {
    const main = await windowOpens();
    await main.opened;
    main.types("Half a sentence");
    const second = await windowOpens();
    second.unread();
    await second.opened;
    await rests();
    expect(second.shows()).toBe("Half a sentence");
  });
});

describe("what a window that opens may miss", () => {
  /** The disk takes its time: what it has is read before the save is through. */
  async function opensDuringASave(next: string[]) {
    const main = await windowOpens();
    await main.opened;
    main.types("Ship it");
    await rests();
    let written = () => {};
    app.writing = new Promise((done) => { written = done; });
    for (const text of next) { main.types(text); window.dispatchEvent(new Event("blur")); }
    await vi.advanceTimersByTimeAsync(0);
    const second = await windowOpens();
    await second.opened;
    expect(second.shows(), "as the disk still has it").toBe("Ship it");
    written();
    app.writing = null;
    await rests();
    return { main, second };
  }

  it.each([
    ["a message sent", [""], ""],
    ["a message sent and the next one begun", ["", "And the docs"], "And the docs"],
    ["a text typed on", ["Ship it, please"], "Ship it, please"],
  ])("is said once more when it is saved: %s", async (_, next, stands) => {
    const { main, second } = await opensDuringASave(next);
    expect([main.shows(), second.shows()]).toEqual([stands, stands]);
  });

  it("does not bring back what was sent from here before it was said once more", async () => {
    const { main, second } = await twoWindows();
    let written = () => {};
    app.writing = new Promise((done) => { written = done; });
    main.types("Ship it");
    await rests();
    expect(second.shows()).toBe("Ship it");
    second.types("");
    await vi.advanceTimersByTimeAsync(0);
    written();
    app.writing = null;
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["", ""]);
  });

  it("does not bring back in the other window what was sent while its save was still under way", async () => {
    const { main, second } = await twoWindows();
    let written = () => {};
    app.writing = new Promise((done) => { written = done; });
    main.types("Ship it");
    await rests();
    expect(second.shows()).toBe("Ship it");
    // A second save begins before the first has ended, and both have the message to say once more.
    main.types("");
    await rests();
    expect(second.shows()).toBe("");
    written();
    app.writing = null;
    await rests();
    expect([main.shows(), second.shows()]).toEqual(["", ""]);
    expect(app.disk).toEqual({});
  });
});

it("saves the text that still stands here when another window's different one was sent", async () => {
  const { main, second } = await twoWindows();
  main.types("From the one");
  second.types("From the other");
  await rests();
  second.types("");
  await rests();
  expect([main.shows(), second.shows()]).toEqual(["From the one", ""]);
  expect(app.disk, "a restart brings it back").toEqual({ chat: "From the one" });
});

it("leaves alone what was written since the other window's text was sent", async () => {
  const { main, second } = await twoWindows();
  main.types("From the one");
  second.types("From the other");
  await rests();
  second.types("");
  second.types("The next one");
  await rests();
  expect([main.shows(), second.shows()]).toEqual(["From the one", "The next one"]);
  expect(app.disk, "saved last").toEqual({ chat: "The next one" });
});

it("leaves the saving to the window it was typed in", async () => {
  const { main, second } = await twoWindows();
  const third = await windowOpens();
  await third.opened;
  main.types("From the one");
  await vi.advanceTimersByTimeAsync(50);
  third.types("From the other");
  await vi.advanceTimersByTimeAsync(50);
  // Typed and taken back: this window has something to save when it is told of the first one's text.
  second.types("Oh");
  second.types("");
  await rests();
  expect([main.shows(), second.shows(), third.shows()]).toEqual(["From the one", "From the one", "From the other"]);
  expect(app.disk, "saved last").toEqual({ chat: "From the other" });
});

it("does not leave a sent message on the disk when another text comes in the same moment", async () => {
  const { main, second } = await twoWindows();
  main.types("From the one");
  await vi.advanceTimersByTimeAsync(5);
  second.types("Ship it");
  // What the one says is on its way a little longer.
  let arrive = () => {};
  app.saying = new Promise((done) => { arrive = done; });
  await vi.advanceTimersByTimeAsync(397);
  app.saying = null;
  await vi.advanceTimersByTimeAsync(5);
  expect(app.disk).toEqual({ chat: "Ship it" });
  second.types("");
  arrive();
  await rests();
  expect([main.shows(), second.shows()]).toEqual(["From the one", "From the one"]);
  expect(app.disk).toEqual({ chat: "From the one" });
});

it("saves nothing again over what it hears late", async () => {
  const { main, second } = await twoWindows();
  const third = await windowOpens();
  await third.opened;
  for (const one of [main, second]) one.lists("chat", "other", "new");
  main.types("From the one", "new");
  second.types("From the other", "new");
  await rests();
  second.types("", "new");
  await rests();
  main.types("", "new");
  await rests();
  expect(app.disk).toEqual({});
  third.lists("chat", "other", "new");
  await rests();
  expect(third.shows("new")).toBe("");
  expect(app.disk, "both were sent").toEqual({});
});

it("forgets with the chat what another window wrote in it", async () => {
  const { main, second } = await twoWindows();
  main.types("Secret plans");
  await rests();
  second.clearDrafts((tabId) => tabId === "chat");
  second.setDraft("chat", "Mine", "kept");
  expect(second.shows()).toBe("Mine");
});
