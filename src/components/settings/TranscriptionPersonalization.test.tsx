import "@testing-library/dom";
import { openFolds } from "@/test/settingsFold";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { TranscriptionDiagnostic, TranscriptionPersonalizationData } from "@/lib/transcriptionPersonalization";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn(), start: vi.fn(), stop: vi.fn(), listen: vi.fn(), off: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@/lib/api", () => ({ errorMessage: (e: unknown) => String(e) }));
vi.mock("@/lib/dictation", () => ({ startDictation: mocks.start, stopDictation: mocks.stop, useDictation: () => ({ phase: "idle", target: null, error: null }) }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ projects: [{ path: "/project", name: "Project" }], sessions: [] }) }));
import { TranscriptionPersonalization } from "./TranscriptionPersonalization";

let diagnostic: (event: { payload: TranscriptionDiagnostic }) => void;
const initial = (): TranscriptionPersonalizationData => ({ options: { context: false, project: false, session: false, terminal: false, composer: false, remoteContext: false, dictionary: false, replacements: false, snippets: false, learn: false, guards: false, noiseGuard: false, retakes: false, normalize: false, code: false, fillers: false, language: null, sensitiveTargets: [] }, entries: [] });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.listen.mockImplementation(async (event, callback) => { if (event === "transcription_diagnostic") diagnostic = callback; return mocks.off; });
  mocks.invoke.mockImplementation(async (command, args) => command === "transcription_personalization_save" ? args.data : initial());
});
afterEach(cleanup);

/** Wait for the words to be read, then open the page's folds. */
async function opened() {
  await screen.findByRole("button", { name: "Add term" });
  openFolds();
}

it("saves a scoped dictionary spelling through the local store", async () => {
  render(<TranscriptionPersonalization />);
  await opened();
  fireEvent.click(await screen.findByRole("button", { name: "Add term" }));
  fireEvent.change(screen.getByLabelText("Written term"), { target: { value: "TerminalX" } });
  fireEvent.change(screen.getByLabelText("Sounds like (one spelling per line)"), { target: { value: "terminal ex" } });
  fireEvent.change(screen.getByLabelText("Scope"), { target: { value: "/project" } });
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("transcription_personalization_save", { data: { ...initial(), entries: [expect.objectContaining({ kind: "vocabulary", heard: "", written: "TerminalX", soundsLike: ["terminal ex"], project: "/project" })] } }));
  expect(await screen.findByText("TerminalX")).toBeTruthy();
});

it("keeps failed saves visible and leaves the last saved setting intact", async () => {
  render(<TranscriptionPersonalization />);
  await opened();
  const control = await screen.findByRole("switch", { name: "Listen for words from your work" });
  mocks.invoke.mockRejectedValueOnce(new Error("Store unavailable"));
  fireEvent.click(control);
  expect((await screen.findByRole("alert")).textContent).toContain("Store unavailable");
  expect(control.getAttribute("aria-checked")).toBe("false");
});

it("starts real dictation and displays only diagnostic-target events", async () => {
  const { unmount } = render(<TranscriptionPersonalization />);
  await opened();
  const start = await screen.findByRole("button", { name: "Start test" });
  await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(start);
  expect(mocks.start).toHaveBeenCalledWith("transcription-test", { target: "transcription-test", project: null, coding: true, remote: false, sensitive: false, projectTerms: [], session: [], terminal: [], composer: "" });
  act(() => diagnostic({ payload: { raw: "private other transcript", finalText: "unrelated", biasTerms: [], engine: "Apple", target: "other-tab" } }));
  expect(screen.queryByText("private other transcript")).toBeNull();
  act(() => diagnostic({ payload: { raw: "terminal ex", finalText: "TerminalX", biasTerms: ["TerminalX"], engine: "Apple", target: "transcription-test" } }));
  expect(screen.getByText("terminal ex")).toBeTruthy();
  expect(screen.getByText("TerminalX")).toBeTruthy();
  expect(screen.getByText("Bias terms: TerminalX")).toBeTruthy();
  unmount();
  expect(mocks.off).toHaveBeenCalled();
  expect(mocks.stop).not.toHaveBeenCalled();
});

it("only reads project names with context enabled and passes them to the diagnostic", async () => {
  render(<TranscriptionPersonalization />);
  await opened();
  fireEvent.change(await screen.findByLabelText("As if in"), { target: { value: "/project" } });
  expect(mocks.invoke).not.toHaveBeenCalledWith("transcription_project_terms", expect.anything());
  mocks.invoke.mockImplementation(async (command, args) => command === "transcription_project_terms" ? ["TranscriptionTab.tsx"] : command === "transcription_personalization_save" ? args.data : initial());
  fireEvent.click(screen.getByRole("switch", { name: "Listen for words from your work" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "Listen for words from your work" }).getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("switch", { name: "File names and branch" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("transcription_project_terms", { cwd: "/project" }));
  const start = screen.getByRole("button", { name: "Start test" });
  await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(start);
  expect(mocks.start).toHaveBeenCalledWith("transcription-test", expect.objectContaining({ project: "/project", projectTerms: ["TranscriptionTab.tsx"] }));
});

it("clears diagnostic content on reset and ignores delayed results", async () => {
  render(<TranscriptionPersonalization />);
  await opened();
  const start = await screen.findByRole("button", { name: "Start test" });
  await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(start);
  const payload = { raw: "old recording", finalText: "old result", biasTerms: [], engine: "Apple", target: "transcription-test" };
  act(() => diagnostic({ payload }));
  expect(screen.getByText("old recording")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Delete all words and turn everything off…" }));
  fireEvent.click(screen.getByRole("button", { name: "Reset everything" }));
  await waitFor(() => expect(screen.queryByText("old recording")).toBeNull());
  act(() => diagnostic({ payload }));
  expect(screen.queryByText("old recording")).toBeNull();
});

it("reloads after a revision conflict without losing the entry being edited", async () => {
  render(<TranscriptionPersonalization />);
  await opened();
  fireEvent.click(await screen.findByRole("button", { name: "Add term" }));
  fireEvent.change(screen.getByLabelText("Written term"), { target: { value: "TerminalX" } });
  mocks.invoke.mockRejectedValueOnce(new Error("Personalization changed; reload before saving"));
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await screen.findByRole("alert");
  mocks.invoke.mockResolvedValueOnce({ ...initial(), revision: 2 });
  fireEvent.click(screen.getByRole("button", { name: "Read them again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect((screen.getByLabelText("Written term") as HTMLTextAreaElement).value).toBe("TerminalX");
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenLastCalledWith("transcription_personalization_save", { data: expect.objectContaining({ revision: 2, entries: [expect.objectContaining({ written: "TerminalX" })] }) }));
});

it("imports entries against the current store revision instead of the exported revision", async () => {
  mocks.invoke.mockResolvedValueOnce({ ...initial(), revision: 5 });
  const { container } = render(<TranscriptionPersonalization />);
  await opened();
  await screen.findByRole("button", { name: "Import…" });
  const file = new File(["{}"], "personalization.json", { type: "application/json" });
  Object.defineProperty(file, "text", { value: async () => JSON.stringify({ ...initial(), revision: 20 }) });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("transcription_personalization_save", { data: { ...initial(), revision: 5 } }));
});

it("does not write an export when the native save dialog is cancelled", async () => {
  mocks.save.mockResolvedValueOnce(null);
  render(<TranscriptionPersonalization />);
  await opened();
  fireEvent.click(await screen.findByRole("button", { name: "Export…" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalled());
  expect(mocks.invoke).not.toHaveBeenCalledWith("transcription_personalization_export", expect.anything());
});

it("exports to the path chosen in the native save dialog", async () => {
  mocks.save.mockResolvedValueOnce("/tmp/chosen-transcription.json");
  render(<TranscriptionPersonalization />);
  await opened();
  fireEvent.click(await screen.findByRole("button", { name: "Export…" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("transcription_personalization_export", { path: "/tmp/chosen-transcription.json" }));
});

it("shows native export errors and makes retry available", async () => {
  mocks.save.mockResolvedValueOnce("/tmp/chosen-transcription.json");
  render(<TranscriptionPersonalization />);
  await opened();
  const button = await screen.findByRole("button", { name: "Export…" });
  mocks.invoke.mockRejectedValueOnce(new Error("Export destination is not writable"));
  fireEvent.click(button);
  expect((await screen.findByRole("alert")).textContent).toContain("Export destination is not writable");
  expect((button as HTMLButtonElement).disabled).toBe(false);
});

it("loads project code symbols when enabled and forwards them with identifier repair and Hex opt-in toggles", async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "transcription_personalization_save") return args.data;
    if (command === "transcription_project_terms") return ["skills-lock.json"];
    if (command === "transcription_project_symbols") return ["SessionManager"];
    if (command === "transcription_hex_status") {
      return {
        installed: false,
        enabled: false,
        active: false,
        source: "none",
        message: "Hex is not installed on this Mac. Using TerminalX's built-in local transcription.",
      };
    }
    return initial();
  });
  render(<TranscriptionPersonalization />);
  await opened();
  expect((await screen.findByTestId("hex-integration-status")).textContent).toContain("Hex is not installed");

  fireEvent.change(screen.getByLabelText("As if in"), { target: { value: "/project" } });
  fireEvent.click(screen.getByRole("switch", { name: "Listen for words from your work" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "Listen for words from your work" }).getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("switch", { name: "File names and branch" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("transcription_project_terms", { cwd: "/project" }));
  expect(mocks.invoke).not.toHaveBeenCalledWith("transcription_project_symbols", expect.anything());

  fireEvent.click(screen.getByRole("switch", { name: "Names in your code" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("transcription_project_symbols", { cwd: "/project" }));

  fireEvent.click(screen.getByRole("switch", { name: "Fix file and code names" }));
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenLastCalledWith(
      "transcription_personalization_save",
      expect.objectContaining({ data: expect.objectContaining({ options: expect.objectContaining({ identifierRepair: true }) }) }),
    ),
  );

  fireEvent.click(screen.getByRole("switch", { name: "Use the Hex app" }));
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(
      "transcription_personalization_save",
      expect.objectContaining({ data: expect.objectContaining({ options: expect.objectContaining({ hexBridge: true }) }) }),
    ),
  );

  const start = screen.getByRole("button", { name: "Start test" });
  await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(start);
  expect(mocks.start).toHaveBeenCalledWith(
    "transcription-test",
    expect.objectContaining({
      project: "/project",
      projectTerms: ["skills-lock.json"],
      projectSymbols: ["SessionManager"],
    }),
  );
});
