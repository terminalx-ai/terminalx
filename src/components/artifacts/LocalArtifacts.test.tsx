import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolCallRow } from "@/components/chat/ToolCallRow";
import type { ToolCall } from "@/lib/transcript";
import type { ArtifactEditorEntry } from "@/lib/editors";
import type { LocalArtifactContent, LocalArtifactRecord } from "@/lib/localArtifacts";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listen: vi.fn<(event: string, cb: (ev: { payload: unknown }) => void) => Promise<() => void>>(),
  openArtifactTab: vi.fn(),
  drafts: new Map<string, string>(),
  listeners: new Map<string, (ev: { payload: unknown }) => void>(),
}));

vi.mock("@/lib/api", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => mocks.invoke(cmd, args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: (ev: { payload: unknown }) => void) => {
    mocks.listeners.set(event, cb);
    return Promise.resolve(() => {
      mocks.listeners.delete(event);
    });
  },
}));
vi.mock("@/lib/editors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/editors")>()),
  openArtifactTab: (...args: unknown[]) => mocks.openArtifactTab(...args),
}));
vi.mock("@/lib/drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drafts")>()),
  getDraft: (tabId: string) => mocks.drafts.get(tabId) ?? "",
  setDraft: (tabId: string, text: string) => {
    mocks.drafts.set(tabId, text);
    return 1;
  },
}));
vi.mock("@/lib/sessions", () => ({
  getSessionStore: () => ({
    sessions: [
      {
        id: "sess-1",
        tabs: [{ id: "tab-1", harness: "claude", title: "Claude Code" }],
      },
    ],
  }),
}));
vi.mock("@/lib/terminal", () => ({
  getTerminalState: () => ({
    selected: {
      "sess-1": { kind: "agent", id: "tab-1" },
    },
  }),
}));

import { LocalArtifactsTab } from "./LocalArtifactsTab";
import { LocalArtifactViewer } from "./LocalArtifactViewer";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const SAMPLE_RECORD: LocalArtifactRecord = {
  id: "benchmark-report",
  slug: "benchmark-report",
  title: "Benchmark Report",
  sessionId: "sess-1",
  kind: "html",
  contentType: "text/html",
  latestVersion: 2,
  updatedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  sourceTabId: "tab-1",
  sourceTabTitle: "Claude Code",
  versions: [
    {
      version: 2,
      filename: "benchmark-report.v2.html",
      path: "/home/.raccoon/artifacts/sess-1/benchmark-report/v2/benchmark-report.v2.html",
      sizeBytes: 2048,
      contentType: "text/html",
      createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      sourceTabId: "tab-1",
      sourceTabTitle: "Claude Code",
    },
    {
      version: 1,
      filename: "benchmark-report.v1.html",
      path: "/home/.raccoon/artifacts/sess-1/benchmark-report/v1/benchmark-report.v1.html",
      sizeBytes: 1024,
      contentType: "text/html",
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      sourceTabId: "tab-1",
      sourceTabTitle: "Claude Code",
    },
  ],
};

let storedArtifacts: LocalArtifactRecord[] = [];
const storedContents = new Map<string, LocalArtifactContent>();

beforeEach(() => {
  storedArtifacts = [];
  storedContents.clear();
  mocks.drafts.clear();
  mocks.listeners.clear();
  mocks.openArtifactTab.mockReset();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "local_artifacts_list") return [...storedArtifacts];
    if (cmd === "local_artifact_content") {
      const slug = String(args?.slug ?? "");
      const version = args?.version ?? storedArtifacts.find((a) => a.slug === slug)?.latestVersion ?? 1;
      const found = storedContents.get(`${slug}:v${version}`);
      if (!found) throw new Error(`missing content ${slug}:v${version}`);
      return found;
    }
    if (cmd === "local_artifact_publish_bytes") {
      const filename = String(args?.filename ?? "dropped.html");
      const slug = filename.replace(/\.[^.]+$/, "").toLowerCase();
      const rec: LocalArtifactRecord = {
        id: slug,
        slug,
        title: slug,
        sessionId: String(args?.sessionId ?? "sess-1"),
        kind: filename.endsWith(".pdf") ? "pdf" : filename.endsWith(".png") ? "image" : "html",
        contentType: filename.endsWith(".pdf") ? "application/pdf" : filename.endsWith(".png") ? "image/png" : "text/html",
        latestVersion: 1,
        updatedAt: new Date().toISOString(),
        sourceTabTitle: "Dropped",
        versions: [
          {
            version: 1,
            filename: `${slug}.v1.html`,
            path: `/home/.raccoon/artifacts/sess-1/${slug}/v1/${slug}.v1.html`,
            sizeBytes: 64,
            contentType: "text/html",
            createdAt: new Date().toISOString(),
            sourceTabTitle: "Dropped",
          },
        ],
      };
      storedArtifacts = [rec, ...storedArtifacts];
      storedContents.set(`${slug}:v1`, {
        slug,
        title: slug,
        version: 1,
        kind: rec.kind,
        contentType: rec.contentType,
        path: rec.versions[0].path,
        sizeBytes: 64,
        createdAt: rec.updatedAt,
        text: rec.kind === "html" ? "<h1>Dropped</h1>" : null,
        dataBase64: rec.kind === "html" ? null : "AQID",
      });
      return rec;
    }
    if (cmd === "local_artifact_open_in_browser" || cmd === "local_artifact_reveal_file") {
      return undefined;
    }
    throw new Error(`unexpected command ${cmd}`);
  });
});

afterEach(() => {
  cleanup();
});

it("shows empty state with publish hint and supports dropping HTML/images/PDFs (PRO-245)", async () => {
  render(<LocalArtifactsTab sessionId="sess-1" cwd="/repo" tabId="tab-1" active />);

  expect(await screen.findByText("Nothing published yet")).toBeTruthy();
  expect(screen.getByTestId("artifacts-publish-hint").textContent).toContain("terminalx artifact publish");
  expect(screen.getByTestId("artifacts-drop-zone").textContent).toContain("Drop HTML, images or PDFs");

  // Drop an HTML file onto the panel
  const droppedFile = new File(["<h1>Live chart</h1>"], "chart.html", { type: "text/html" });
  Object.defineProperty(droppedFile, "arrayBuffer", {
    value: () => Promise.resolve(new TextEncoder().encode("<h1>Live chart</h1>").buffer),
  });
  fireEvent.drop(screen.getByTestId("panel-artifacts"), {
    dataTransfer: { files: [droppedFile] },
  });

  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(
      "local_artifact_publish_bytes",
      expect.objectContaining({ sessionId: "sess-1", filename: "chart.html" }),
    ),
  );
  expect(await screen.findByTestId("artifact-card-chart")).toBeTruthy();
});

it("renders sandboxed card grid without allow-same-origin, updates on artifacts_changed, and opens centre tab (PRO-245)", async () => {
  storedContents.set("benchmark-report:v2", {
    slug: "benchmark-report",
    title: "Benchmark Report",
    version: 2,
    kind: "html",
    contentType: "text/html",
    path: SAMPLE_RECORD.versions[0].path,
    sizeBytes: 2048,
    createdAt: SAMPLE_RECORD.updatedAt,
    text: "<h1>Benchmark v2</h1><script>window.__ok = 1</script>",
  });

  render(<LocalArtifactsTab sessionId="sess-1" cwd="/repo" tabId="tab-1" active />);
  expect(await screen.findByText("Nothing published yet")).toBeTruthy();

  // Simulate backend publishing an artifact and emitting artifacts_changed
  storedArtifacts = [SAMPLE_RECORD];
  await act(async () => {
    mocks.listeners.get("artifacts_changed")?.({ payload: { sessionId: "sess-1" } });
  });

  const card = await screen.findByTestId("artifact-card-benchmark-report");
  expect(card.textContent).toContain("Benchmark Report");
  expect(screen.getByTestId("artifact-version-benchmark-report").textContent).toBe("v2");
  expect(card.textContent).toContain("Claude Code");

  const previewFrame = (await screen.findByTestId("artifact-preview-iframe-benchmark-report")) as HTMLIFrameElement;
  expect(previewFrame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(previewFrame.getAttribute("sandbox")).not.toContain("allow-same-origin");

  fireEvent.click(card);
  expect(mocks.openArtifactTab).toHaveBeenCalledWith("sess-1", "/repo", {
    slug: "benchmark-report",
    title: "Benchmark Report",
    version: 2,
  });
});

it("renders centre LocalArtifactViewer with Sandboxed badge, version selector, Add to chat, Open in browser, and Reveal file (PRO-245)", async () => {
  storedArtifacts = [SAMPLE_RECORD];
  storedContents.set("benchmark-report:v2", {
    slug: "benchmark-report",
    title: "Benchmark Report",
    version: 2,
    kind: "html",
    contentType: "text/html",
    path: SAMPLE_RECORD.versions[0].path,
    sizeBytes: 2048,
    createdAt: SAMPLE_RECORD.updatedAt,
    text: "<h1>Version 2 body</h1>",
  });
  storedContents.set("benchmark-report:v1", {
    slug: "benchmark-report",
    title: "Benchmark Report",
    version: 1,
    kind: "html",
    contentType: "text/html",
    path: SAMPLE_RECORD.versions[1].path,
    sizeBytes: 1024,
    createdAt: SAMPLE_RECORD.versions[1].createdAt,
    text: "<h1>Version 1 body</h1>",
  });

  const entry: ArtifactEditorEntry = {
    id: '["sess-1","artifact","benchmark-report"]',
    sessionId: "sess-1",
    root: "/repo",
    workspaceRoot: "/repo",
    rel: "benchmark-report",
    name: "Benchmark Report",
    kind: "artifact",
    dirty: false,
    viewMode: "preview",
    artifact: { sessionId: "sess-1", slug: "benchmark-report", title: "Benchmark Report", version: 2 },
  };

  render(<LocalArtifactViewer entry={entry} visible />);

  expect(screen.getByTestId("artifact-sandboxed-badge").textContent).toContain("Sandboxed");
  const iframe = (await screen.findByTestId("local-artifact-iframe")) as HTMLIFrameElement;
  expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
  expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(iframe.getAttribute("srcdoc")).toContain("Version 2 body");

  // Switch to v1 via OnyxSelect version selector (zero native <select>)
  expect(document.querySelector("select")).toBeNull();
  const select = await screen.findByTestId("artifact-version-select");
  fireEvent.click(select);
  fireEvent.click(await screen.findByRole("option", { name: /^v1\b/ }));
  await waitFor(() =>
    expect((screen.getByTestId("local-artifact-iframe") as HTMLIFrameElement).getAttribute("srcdoc")).toContain("Version 1 body"),
  );

  // Add to chat inserts @path
  fireEvent.click(screen.getByTestId("artifact-add-to-chat"));
  expect(mocks.drafts.get("tab-1")).toContain(`@${SAMPLE_RECORD.versions[1].path}`);

  // Open in browser & Reveal file
  fireEvent.click(screen.getByTestId("artifact-open-in-browser"));
  expect(mocks.invoke).toHaveBeenCalledWith("local_artifact_open_in_browser", {
    sessionId: "sess-1",
    slug: "benchmark-report",
    version: 1,
  });
  fireEvent.click(screen.getByTestId("artifact-reveal-file"));
  expect(mocks.invoke).toHaveBeenCalledWith("local_artifact_reveal_file", {
    sessionId: "sess-1",
    slug: "benchmark-report",
    version: 1,
  });
});

it("renders the 'Artifact published' chat card with Open, Open in browser, and Reveal file actions (PRO-245)", () => {
  const call: ToolCall = {
    callId: "artifact:benchmark-report:v2",
    name: "terminalx.artifact.publish",
    toolType: "other",
    seq: 12,
    input: {
      sessionId: "sess-1",
      slug: "benchmark-report",
      title: "Benchmark Report",
      version: 2,
      sizeBytes: 2048,
      path: SAMPLE_RECORD.versions[0].path,
    },
    result: { text: "Published Benchmark Report (v2) to Artifacts", isError: false },
  };

  render(<ToolCallRow call={call} sessionId="sess-1" cwd="/repo" />);

  const card = screen.getByTestId("artifact-published-card");
  expect(card.textContent).toContain("Artifact published");
  expect(screen.getByTestId("artifact-card-title").textContent).toBe("Benchmark Report");
  expect(screen.getByTestId("artifact-card-version").textContent).toBe("v2");

  fireEvent.click(screen.getByTestId("artifact-card-open"));
  expect(mocks.openArtifactTab).toHaveBeenCalledWith("sess-1", "/repo", {
    slug: "benchmark-report",
    title: "Benchmark Report",
    version: 2,
  });

  fireEvent.click(screen.getByTestId("artifact-card-open-browser"));
  expect(mocks.invoke).toHaveBeenCalledWith("local_artifact_open_in_browser", {
    sessionId: "sess-1",
    slug: "benchmark-report",
    version: 2,
  });

  fireEvent.click(screen.getByTestId("artifact-card-reveal"));
  expect(mocks.invoke).toHaveBeenCalledWith("local_artifact_reveal_file", {
    sessionId: "sess-1",
    slug: "benchmark-report",
    version: 2,
  });
});

it("filters multiple local artifacts and recovers cleanly from no-match queries", async () => {
  const secondRecord: LocalArtifactRecord = {
    ...SAMPLE_RECORD,
    id: "architecture-notes",
    slug: "architecture-notes",
    title: "Architecture Notes",
    kind: "markdown",
    contentType: "text/markdown",
    latestVersion: 1,
    versions: [{ ...SAMPLE_RECORD.versions[1], version: 1, contentType: "text/markdown" }],
  };
  // The filter comes once there is enough to narrow.
  const more = Array.from({ length: 7 }, (_, n): LocalArtifactRecord => ({ ...SAMPLE_RECORD, id: `page-${n}`, slug: `page-${n}`, title: `Page ${n}` }));
  storedArtifacts = [SAMPLE_RECORD, secondRecord, ...more];
  storedContents.set("benchmark-report:v2", {
    slug: "benchmark-report",
    title: "Benchmark Report",
    version: 2,
    kind: "html",
    contentType: "text/html",
    path: SAMPLE_RECORD.versions[0].path,
    sizeBytes: 2048,
    createdAt: SAMPLE_RECORD.updatedAt,
    text: "<h1>Bench</h1>",
  });
  storedContents.set("architecture-notes:v1", {
    slug: "architecture-notes",
    title: "Architecture Notes",
    version: 1,
    kind: "markdown",
    contentType: "text/markdown",
    path: secondRecord.versions[0].path,
    sizeBytes: 512,
    createdAt: secondRecord.updatedAt,
    text: "# Architecture\n\nClean boundaries.",
  });

  render(<LocalArtifactsTab sessionId="sess-1" cwd="/repo" tabId="tab-1" active />);
  await screen.findByTestId("artifact-card-benchmark-report");
  expect(screen.getByTestId("artifact-card-architecture-notes")).toBeTruthy();

  const search = screen.getByTestId("artifacts-search-input");
  fireEvent.change(search, { target: { value: "arch" } });
  expect(screen.queryByTestId("artifact-card-benchmark-report")).toBeNull();
  expect(screen.getByTestId("artifact-card-architecture-notes")).toBeTruthy();

  fireEvent.change(search, { target: { value: "nonexistent" } });
  const noMatch = screen.getByTestId("artifacts-no-match");
  expect(noMatch.textContent).toContain("nonexistent");
  fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
  expect(screen.getByTestId("artifact-card-benchmark-report")).toBeTruthy();
});

it("renders Excalidraw thumbnail cards and Preview/JSON Source toggle in LocalArtifactViewer", async () => {
  const diagramJson = JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: [
      { id: "r1", type: "rectangle", x: 0, y: 0, width: 120, height: 60 },
    ],
  });
  const excalidrawRecord: LocalArtifactRecord = {
    id: "system-diagram",
    slug: "system-diagram",
    title: "System Diagram",
    sessionId: "sess-1",
    kind: "excalidraw",
    contentType: "application/vnd.excalidraw+json",
    latestVersion: 1,
    updatedAt: new Date().toISOString(),
    versions: [
      {
        version: 1,
        filename: "system-diagram.v1.excalidraw",
        path: "/home/.raccoon/artifacts/sess-1/system-diagram/v1/system-diagram.v1.excalidraw",
        sizeBytes: diagramJson.length,
        contentType: "application/vnd.excalidraw+json",
        createdAt: new Date().toISOString(),
      },
    ],
  };
  storedArtifacts = [excalidrawRecord];
  storedContents.set("system-diagram:v1", {
    slug: "system-diagram",
    title: "System Diagram",
    version: 1,
    kind: "excalidraw",
    contentType: "application/vnd.excalidraw+json",
    path: excalidrawRecord.versions[0].path,
    sizeBytes: diagramJson.length,
    createdAt: excalidrawRecord.updatedAt,
    text: diagramJson,
  });

  // Card thumbnail
  const { unmount } = render(<LocalArtifactsTab sessionId="sess-1" cwd="/repo" tabId="tab-1" active />);
  expect(await screen.findByTestId("artifact-preview-excalidraw-system-diagram")).toBeTruthy();
  expect(screen.getByTestId("excalidraw-thumbnail")).toBeTruthy();
  unmount();

  // Full viewer with Preview / JSON Source toggle
  const entry: ArtifactEditorEntry = {
    id: '["sess-1","artifact","system-diagram"]',
    sessionId: "sess-1",
    root: "/repo",
    workspaceRoot: "/repo",
    rel: "system-diagram",
    name: "System Diagram",
    kind: "artifact",
    dirty: false,
    viewMode: "preview",
    artifact: { sessionId: "sess-1", slug: "system-diagram", title: "System Diagram", version: 1 },
  };
  render(<LocalArtifactViewer entry={entry} visible />);
  expect(await screen.findByTestId("local-artifact-excalidraw")).toBeTruthy();
  expect(screen.getByTestId("excalidraw-svg")).toBeTruthy();

  fireEvent.click(screen.getByRole("radio", { name: "JSON source" }));
  expect(screen.getByTestId("local-artifact-excalidraw-source").textContent).toContain('"type":"excalidraw"');

  fireEvent.click(screen.getByRole("radio", { name: "Preview" }));
  expect(screen.getByTestId("local-artifact-excalidraw")).toBeTruthy();
});

it("renders published video artifacts in both the Artifacts tab and LocalArtifactViewer", async () => {
  const videoRecord: LocalArtifactRecord = {
    id: "e2e-recording",
    slug: "e2e-recording",
    title: "E2E Recording",
    sessionId: "sess-1",
    kind: "video",
    contentType: "video/mp4",
    latestVersion: 1,
    updatedAt: new Date().toISOString(),
    versions: [
      {
        version: 1,
        filename: "e2e-recording.v1.mp4",
        path: "/home/.raccoon/artifacts/sess-1/e2e-recording/v1/e2e-recording.v1.mp4",
        sizeBytes: 4096,
        contentType: "video/mp4",
        createdAt: new Date().toISOString(),
      },
    ],
  };
  storedArtifacts = [videoRecord];
  storedContents.set("e2e-recording:v1", {
    slug: "e2e-recording",
    title: "E2E Recording",
    version: 1,
    kind: "video",
    contentType: "video/mp4",
    path: videoRecord.versions[0].path,
    sizeBytes: 4096,
    createdAt: videoRecord.updatedAt,
    text: null,
    dataBase64: "AAAAIGZ0eXBtcDQy",
  });

  const { unmount } = render(<LocalArtifactsTab sessionId="sess-1" cwd="/repo" tabId="tab-1" active />);
  expect(await screen.findByTestId("artifact-preview-video-e2e-recording")).toBeTruthy();
  unmount();

  const entry: ArtifactEditorEntry = {
    id: '["sess-1","artifact","e2e-recording"]',
    sessionId: "sess-1",
    root: "/repo",
    workspaceRoot: "/repo",
    rel: "e2e-recording",
    name: "E2E Recording",
    kind: "artifact",
    dirty: false,
    viewMode: "preview",
    artifact: { sessionId: "sess-1", slug: "e2e-recording", title: "E2E Recording", version: 1 },
  };
  render(<LocalArtifactViewer entry={entry} visible />);
  const video = (await screen.findByTestId("local-artifact-video")) as HTMLVideoElement;
  expect(video.tagName).toBe("VIDEO");
  expect(video.getAttribute("src")).toBe("data:video/mp4;base64,AAAAIGZ0eXBtcDQy");
});
