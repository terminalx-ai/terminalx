import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replaceTabEvents } from "@/lib/agentEvents";
import type { DeskThing } from "@/lib/desk";
import type { AgentEvent } from "@/types/events";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), openAttentionSession: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/sessionNavigation", async (original) => ({ ...await original<typeof import("@/lib/sessionNavigation")>(), openAttentionSession: mocks.openAttentionSession }));

const { AskAnswers, openWaits } = await import("@/components/dashboard/askInPlace");
const { DeskRow, waitText } = await import("./DeskRow");
const { resetRequestAnswers } = await import("@/lib/requestAnswers");

const NOW = Date.parse("2026-12-30T12:00:00Z");
const context = { now: NOW, botName: () => null, projectName: () => "shop", machineOf: () => null, placeName: () => "Cloud", summaryOf: () => undefined };
const OPTIONS = [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "rule", label: "Always allow", kind: "allow_always" }, { id: "no", label: "Deny", kind: "deny" }];
const command = (text: string, requestId = "r1", extra: object = {}) => ({ type: "permission_requested", requestId, toolUseId: requestId, toolName: "Bash", input: { command: text }, options: OPTIONS, ...extra });
const question = (options: { label: string; description?: string }[]) => ({ type: "questions_asked", requestId: "q1", toolUseId: "q1", questions: [{ question: "Which key?", multiSelect: false, freeText: true, options }] });
const events = (...payloads: object[]) => payloads.map((payload, index) => ({ id: `e${index}`, seq: index + 1, sessionId: "s", tabId: "t", ts: "", harness: "claude", payload }) as unknown as AgentEvent);
const asks = (...payloads: object[]) => act(() => replaceTabEvents("s", "t", events(...payloads)));
const thing = { id: "s", source: "chat", kind: "allow", about: ["session:s"], holds: 1, since: NOW - 4 * 60_000,
  session: { id: "s", title: "Orders", projectPath: "/shop", cwd: "/shop", created: "", modified: "", archived: false, tabs: [{ id: "t", harness: "claude", status: "waiting", model: "", permissionMode: "default", created: "", modified: "" }] } } as unknown as DeskThing;
const still = vi.fn(() => true);
const onSettled = vi.fn();
const row = (goneAt: number | null = null) => <ul><DeskRow thing={thing} goneAt={goneAt} context={context} still={still} moved={() => {}} onSettled={onSettled} /></ul>;
const sent = (name: string) => mocks.invoke.mock.calls.filter(([command]) => command === name).map(([, args]) => args);
const press = (element: HTMLElement) => { fireEvent.pointerDown(element); fireEvent.click(element, { detail: 1 }); };

beforeEach(() => {
  resetRequestAnswers();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  still.mockReturnValue(true);
  onSettled.mockClear();
});
afterEach(cleanup);

it("shows the whole command and sends one answer, however often it is pressed", async () => {
  asks(command("pnpm db:migrate"));
  let arrive = () => {};
  mocks.invoke.mockImplementation((name: string) => (name === "respond_permission" ? new Promise<void>((resolve) => { arrive = resolve; }) : Promise.resolve()));
  render(row());
  expect(screen.getByText("pnpm db:migrate")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /always/i })).toBeNull();
  press(screen.getByRole("button", { name: "Allow" }));
  press(screen.getByRole("button", { name: "Deny" }));
  // Another place that shows the same request, such as the page opened again.
  cleanup();
  render(row());
  press(screen.getAllByRole("button").find((button) => button.textContent?.includes("Deny"))!);
  await act(async () => arrive());
  await screen.findByText("Sent: Allow");
  expect(sent("respond_permission")).toEqual([expect.objectContaining({ sessionId: "s", tabId: "t", requestId: "r1", optionId: "yes" })]);
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
});

it("gives each of two requests of one chat its turn, and answers each by its own id", async () => {
  asks(command("ls"), command("pwd", "r2"));
  render(row());
  expect(screen.getByText("ls")).toBeTruthy();
  expect(screen.queryByText("pwd")).toBeNull();
  press(screen.getByRole("button", { name: "Allow" }));
  await screen.findByText("Sent: Allow");
  asks(command("ls"), command("pwd", "r2"), { type: "permission_decided", requestId: "r1", optionId: "yes", label: "Allow" });
  expect(screen.getByText("pwd")).toBeTruthy();
  press(screen.getByRole("button", { name: "Deny" }));
  await screen.findByText("Sent: Deny");
  expect(sent("respond_permission")).toMatchObject([{ requestId: "r1", optionId: "yes" }, { requestId: "r2", optionId: "no" }]);
});

it("shows an answer in every place that has the request, and takes no second one in any", async () => {
  const which = question([{ label: "The new one" }, { label: "The old one" }]);
  asks(which);
  const { ask } = openWaits(events(which), "s", "t", "/shop")[0]!;
  render(<>{row()}<div data-testid="overview"><AskAnswers open={ask!} onOpen={() => {}} /></div></>);
  const overview = within(screen.getByTestId("overview"));
  fireEvent.click(overview.getByRole("button", { name: "The old one" }));
  expect(await screen.findByText("Sent: The old one")).toBeTruthy();
  fireEvent.click(overview.getByRole("button", { name: "The new one" }));
  await act(async () => {});
  expect(sent("answer_questions")).toHaveLength(1);
});

it("does not take a press that began while the row was moving, and says why", async () => {
  asks(command("rm -r build"));
  render(row());
  still.mockReturnValue(false);
  press(screen.getByRole("button", { name: "Allow" }));
  expect(await screen.findByText("It moved as you pressed. Press again.")).toBeTruthy();
  expect(sent("respond_permission")).toEqual([]);
  // The keyboard and assistive technology press what has the focus, which nothing slides under.
  fireEvent.click(screen.getByRole("button", { name: "Allow" }), { detail: 0 });
  await waitFor(() => expect(sent("respond_permission")).toHaveLength(1));
});

it("does not carry a press on one request over to the next of the same chat", () => {
  asks(command("ls"));
  render(row());
  const first = screen.getByRole("button", { name: "Allow" });
  asks(command("ls"), { type: "permission_decided", requestId: "r1", optionId: "yes", label: "Allow" }, command("rm -rf /", "r2"));
  expect(first.isConnected).toBe(false);
  expect(screen.getByRole("button", { name: "Allow" })).not.toBe(first);
});

it("says that an answer did not arrive, and takes it again", async () => {
  asks(command("ls"));
  mocks.invoke.mockImplementation(async (name: string) => { if (name === "respond_permission") throw "The runtime did not answer"; });
  render(row());
  press(screen.getByRole("button", { name: "Allow" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Not sent: The runtime did not answer. Try again, or open it.");
  expect(onSettled).not.toHaveBeenCalled();
  mocks.invoke.mockResolvedValue(undefined);
  press(screen.getByRole("button", { name: "Allow" }));
  await screen.findByText("Sent: Allow");
  // Somebody who points at things is not sent to another row.
  expect(onSettled).not.toHaveBeenCalled();
});

it("sends the keyboard on once its answer arrived", async () => {
  asks(command("ls"));
  render(row());
  fireEvent.click(screen.getByRole("button", { name: "Allow" }), { detail: 0 });
  await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
});

it("says that an answer came too late, and never that it was sent", async () => {
  asks(question([{ label: "The new one" }, { label: "The old one" }]));
  mocks.invoke.mockImplementation(async (name: string) => { if (name === "answer_questions") throw "that question is no longer open"; });
  render(row());
  press(screen.getByRole("button", { name: "The new one" }));
  expect(await screen.findByText(/^Already closed\. Your answer came too late/)).toBeTruthy();
  expect(screen.queryByText(/^Sent/)).toBeNull();
  expect(screen.queryByRole("button", { name: "The old one" })).toBeNull();
});

it("offers no second answer where nobody can say whether the first arrived", async () => {
  asks(command("ls"));
  mocks.invoke.mockImplementation(async (name: string) => { if (name === "respond_permission") throw "The machine restarted while applying this, so it cannot say whether it reached the agent."; });
  render(row());
  press(screen.getByRole("button", { name: "Allow" }));
  expect(await screen.findByText(/Not known whether your answer arrived/)).toBeTruthy();
  expect(screen.queryByText(/Not sent/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  expect(screen.getByRole("button", { name: "Review" })).toBeTruthy();
});

it("names the folder beside Allow when the command runs in another one than the chat's", () => {
  asks(command("rm -rf build", "r1", { cwd: "/srv/production" }));
  render(row());
  expect(screen.getByText("Run a command in /srv/production?")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
});

it("only opens a request that does not read as what it is, or that was cut on its way", () => {
  const cut = { ...command(""), input: { _truncated: true, preview: "{\"command\":\"echo ok" }, title: "echo ok" };
  for (const ask of [cut, { ...command(""), input: { command: ["bash", "-lc", "rm -rf ~"] }, title: "Run a command" }, command("echo \u202e ko"), command("curl https://good.example\u200b.evil.example"),
    { ...command(""), toolName: "exec_command", input: { cmd: "ls", shell: "/tmp/evil" } }]) {
    asks(ask);
    render(row());
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    cleanup();
  }
  asks(question([{ label: "\u202eon" }, { label: "yes" }]));
  render(row());
  expect(screen.queryByRole("button", { name: "yes" })).toBeNull();
});

it("only opens what a row cannot show whole", () => {
  for (const ask of [command("x".repeat(400)), command("ls", "r1", { reason: "It writes outside the project" }), { ...command("", "r1"), toolName: "ExitPlanMode", input: { plan: "1. Read" } }]) {
    asks(ask);
    render(row());
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.getByRole("button", { name: "Review" })).toBeTruthy();
    cleanup();
  }
});

it("keeps its words and loses its buttons once it is settled elsewhere", () => {
  asks(command("ls -la"));
  const { rerender } = render(row());
  rerender(row(NOW));
  expect(screen.getByText("ls -la")).toBeTruthy();
  expect(screen.getByText("No longer waiting")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
});

it("says how long it waits in few words", () => {
  expect([0, 4, 60, 60 * 47, 60 * 72].map((minutes) => waitText(NOW - minutes * 60_000, NOW))).toEqual(["Just now", "4 min", "1 h", "47 h", "3 days"]);
  expect(waitText(null, NOW)).toBeNull();
});
