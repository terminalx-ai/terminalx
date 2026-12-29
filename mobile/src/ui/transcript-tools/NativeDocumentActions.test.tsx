// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import NativeDocumentActions from "./NativeDocumentActions";

const native = vi.hoisted(() => ({ preview: vi.fn(async () => true), share: vi.fn(async () => {}), remove: vi.fn() }));
vi.mock("react-native", () => vi.importActual("react-native-web"));
vi.mock("../../../modules/tx-media", () => ({ nativeMedia: () => native }));
vi.mock("../theme", () => ({ useTheme: () => ({ palette: { muted: "gray", accent: "blue" } }) }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "test" }));
vi.mock("expo-file-system", () => ({ Paths: { cache: "file:///cache" }, File: class {
  exists = true;
  uri: string;
  constructor(dir: string, name: string) { this.uri = `${dir}/${name}`; }
  write = vi.fn(async () => {});
  delete = native.remove;
} }));
afterEach(() => vi.clearAllMocks());

it("opens a downloaded PDF directly and keeps explicit native share available", async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<NativeDocumentActions uri="file:///cache/report.pdf" mediaType="application/pdf" name="report.pdf" />));
  expect(native.preview).toHaveBeenCalledWith("file:///cache/report.pdf", "application/pdf");
  expect(native.share).not.toHaveBeenCalled();
  await act(async () => (container.querySelector('[aria-label="Share or save report.pdf"]') as HTMLElement).click());
  expect(native.share).toHaveBeenCalledWith("file:///cache/report.pdf", "application/pdf");
  await act(async () => root.unmount());
  expect(native.remove).not.toHaveBeenCalled();
});

it("offers an actionable unsupported-format fallback and cleans its own inline copy", async () => {
  native.preview.mockResolvedValue(false);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<NativeDocumentActions uri="data:application/octet-stream;base64,QUJD" mediaType="application/octet-stream" name="archive.bin" />));
  expect(container.textContent).toContain("No preview is available for this format");
  expect(container.textContent).toContain("Share or save");
  expect(native.share).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  expect(native.remove).toHaveBeenCalledOnce();
});

it("shows native errors and permits another open attempt", async () => {
  native.preview.mockRejectedValueOnce(new Error("Could not open the PDF. Try again."));
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<NativeDocumentActions uri="file:///cache/report.pdf" mediaType="application/pdf" name="report.pdf" />));
  expect(container.textContent).toContain("Try again");
  native.preview.mockResolvedValue(true);
  await act(async () => (container.querySelector('[aria-label="Open report.pdf"]') as HTMLElement).click());
  expect(container.textContent).not.toContain("Try again");
  await act(async () => root.unmount());
});

it("waits for a user action when a document is selected automatically", async () => {
  native.preview.mockResolvedValue(true);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<NativeDocumentActions autoOpen={false} uri="file:///cache/report.pdf" mediaType="application/pdf" name="report.pdf" />));
  expect(native.preview).not.toHaveBeenCalled();
  await act(async () => (container.querySelector('[aria-label="Open report.pdf"]') as HTMLElement).click());
  expect(native.preview).toHaveBeenCalledWith("file:///cache/report.pdf", "application/pdf");
  await act(async () => root.unmount());
});
