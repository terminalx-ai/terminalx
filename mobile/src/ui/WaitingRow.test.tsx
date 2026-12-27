// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { HostApi } from "@mobile/data/host-api";
import type { ChatRow } from "@mobile/data/session-list";
import { WAITING_READS, useWaitingAsks } from "@mobile/data/use-waiting-asks";
import { WaitingRow } from "./WaitingRow";
import { stage } from "./testing/kit";

vi.mock("react-native", () => import("@mobile/ui/testing/native"));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());

const page = stage();

const row = (id: string, over: Partial<ChatRow> = {}) => ({
  key: id, session: { id }, tabId: `${id}-tab`, title: `Session ${id}`, needsYou: true, archived: false, time: 1,
  status: { status: { id: "needs_permission" }, words: "Needs approval" }, ...over,
}) as unknown as ChatRow;
const event = (id: string, payload: Record<string, unknown>) => ({ id, sessionId: id, tabId: `${id}-tab`, harness: "claude", seq: 1, ts: 1, payload });
const permission = (id: string) => ({ events: [event(id, {
  type: "permission_requested", requestId: `ask-${id}`, toolUseId: "t", toolName: "Bash", input: { command: `git push ${id}` },
  options: [{ id: "yes", label: "Allow once", kind: "allow_once" }, { id: "no", label: "Deny", kind: "deny" }],
})] });
const question = (id: string, count = 2) => ({ events: [event(id, {
  type: "questions_asked", requestId: `ask-${id}`, toolUseId: "t", questions: [{ question: "Where?", header: "Where", multiSelect: false, options: Array.from({ length: count }, (_, index) => ({ label: `Place ${index}`, description: "" })) }],
})] });

function List({ api, rows }: { api: unknown; rows: ChatRow[] }) {
  const asks = useWaitingAsks({ api: api as HostApi, hostId: "h", connected: true, rows });
  return <>{rows.map((item, index) => <WaitingRow key={item.key} row={item} waiting={asks.askOf(item)} busy={asks.answering === item.key} disabled={!!asks.answering && asks.answering !== item.key} error={asks.errors[item.key]} first={index === 0} last={index === rows.length - 1} onOpen={() => undefined} onRespond={(id) => asks.respond(item, id)} onAnswer={(answers) => asks.answer(item, answers)} />)}</>;
}
const host = (over: Record<string, unknown> = {}) => ({
  tail: vi.fn(async (id: string) => permission(id)), canDrive: vi.fn(async () => true), features: vi.fn(async () => ({ questions: 1 })),
  respondPermission: vi.fn(async () => ({ answered: true })), answerQuestions: vi.fn(async () => ({ answered: true })), ...over,
});

it("asks for the approval in the list, answers that session's tab, and stops asking", async () => {
  const api = host();
  await page.show(<List api={api} rows={[row("a")]} />);
  expect(page.container.textContent).toContain("Run this command?");
  expect(page.container.textContent).toContain("git push a");
  await page.press(page.byId("allow-a"));
  expect(api.respondPermission).toHaveBeenCalledExactlyOnceWith("a", "a-tab", "ask-a", "yes");
  expect(page.byId("allow-a")).toBeNull();
});

it("keeps every session's question when they arrive one after another", async () => {
  const arrive: Record<string, () => void> = {};
  const api = host({ tail: vi.fn((id: string) => new Promise((done) => { arrive[id] = () => done(permission(id)); })) });
  const rows = [row("a"), row("b")];
  await page.show(<List api={api} rows={rows} />);
  arrive.a();
  await vi.waitFor(() => expect(page.byId("allow-a")).not.toBeNull());
  arrive.b();
  await vi.waitFor(() => expect(page.byId("allow-b")).not.toBeNull());
  expect(api.tail).toHaveBeenCalledTimes(2);
});

it("offers no answer on a phone that can only look; the row still says what it waits for", async () => {
  await page.show(<List api={host({ canDrive: async () => false })} rows={[row("a")]} />);
  expect(page.byId("session-row-a")!.textContent).toContain("Run this command?");
  expect(page.byId("allow-a")).toBeNull();
  expect(page.byId("deny-a")).toBeNull();
});

it("takes a short question's answer in place, and leaves a long one to the conversation", async () => {
  const api = host({ tail: vi.fn(async (id: string) => question(id, id === "long" ? 5 : 2)) });
  await page.show(<List api={api} rows={[row("a"), row("long")]} />);
  expect(page.byId("answer-long-0")).toBeNull();
  await page.press(page.byId("answer-a-1"));
  expect(api.answerQuestions).toHaveBeenCalledExactlyOnceWith("a", "a-tab", "ask-a", { "Where?": "Place 1" });
});

it("does not answer questions through a computer too old to take them", async () => {
  await page.show(<List api={host({ tail: async (id: string) => question(id), features: async () => ({}) })} rows={[row("a")]} />);
  expect(page.byId("answer-a-0")).toBeNull();
});

it("says why an answer did not arrive, and keeps the question", async () => {
  await page.show(<List api={host({ respondPermission: async () => ({ answered: false, message: "It was already answered." }) })} rows={[row("a")]} />);
  await page.press(page.byId("deny-a"));
  expect(page.container.querySelector('[role="alert"]')!.textContent).toContain("It was already answered.");
  expect(page.byId("deny-a")).not.toBeNull();
});

it("reads only the first few conversations", async () => {
  const api = host();
  await page.show(<List api={api} rows={Array.from({ length: WAITING_READS + 3 }, (_, index) => row(`s${index}`))} />);
  expect(api.tail).toHaveBeenCalledTimes(WAITING_READS);
});
