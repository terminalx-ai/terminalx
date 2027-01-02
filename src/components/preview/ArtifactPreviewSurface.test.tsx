import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactPreviewSurface, parseArtifactUri } from "./ArtifactPreviewSurface";

afterEach(cleanup);

describe("ArtifactPreviewSurface", () => {
  it("parses valid artifact:// URIs and rejects non-artifact URLs", () => {
    expect(parseArtifactUri("artifact://demo-app/index.html")).toEqual({
      scheme: "artifact",
      artifactId: "demo-app",
      path: "/index.html",
      raw: "artifact://demo-app/index.html",
    });
    expect(parseArtifactUri("artifact://preview-1")).toEqual({
      scheme: "artifact",
      artifactId: "preview-1",
      path: "/",
      raw: "artifact://preview-1",
    });
    expect(parseArtifactUri("https://example.com")).toBeNull();
    expect(parseArtifactUri("")).toBeNull();
    expect(parseArtifactUri("artifact://demo-app/\uD800")).toBeNull();
    expect(parseArtifactUri("artifact://demo-app/\u0000index.html")).toBeNull();
    expect(parseArtifactUri("artifact://demo-app/tab\t.html")).toBeNull();
    expect(parseArtifactUri("artifact://demo-app/ctrl\u001f.html")).toBeNull();
    expect(parseArtifactUri("artifact://demo-app/del\u007f.html")).toBeNull();
  });

  it("rejects artifact URLs containing control characters from rendering an iframe", () => {
    render(<ArtifactPreviewSurface url={"artifact://demo-app/\u0000index.html"} />);
    expect(screen.getByTestId("artifact-error-state").textContent).toContain("Invalid artifact URL");
    expect(screen.queryByTestId("artifact-preview-frame")).toBeNull();
  });

  it("builds the frame address from the validated artifact ID and path", () => {
    const { rerender } = render(<ArtifactPreviewSurface url="ARTIFACT://demo-app" />);
    const frame = () => screen.getByTestId("artifact-preview-frame").getAttribute("src");
    expect(frame()).toBe("artifact://demo-app/");
    const url = "artifact://demo-app/a%20b.html?tab=notes#one";
    rerender(<ArtifactPreviewSurface url={url} />);
    expect(frame()).toBe(url);
    rerender(<ArtifactPreviewSurface url="artifact://demo-app/notes <v2>.html?x=a%26b&y=1#two words" />);
    expect(frame()).toBe("artifact://demo-app/notes%20%3Cv2%3E.html?x=a%26b&y=1#two%20words");
    rerender(<ArtifactPreviewSurface url="artifact://demo-app/100%.html" />);
    expect(frame()).toBe("artifact://demo-app/100%25.html");
    rerender(<ArtifactPreviewSurface url="artifact://missing id/index.html" />);
    expect(screen.queryByTestId("artifact-preview-frame")).toBeNull();
  });

  it("renders a calm empty state when no artifact URL is provided", () => {
    render(<ArtifactPreviewSurface url={null} />);
    expect(screen.getByTestId("artifact-empty-state")).toBeTruthy();
    expect(screen.queryByTestId("artifact-preview-frame")).toBeNull();
    expect(screen.getByTestId("artifact-reload-button")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("artifact-copy-button")).toHaveProperty("disabled", true);
  });

  it("renders an error state when given an invalid non-artifact URL", () => {
    render(<ArtifactPreviewSurface url="https://not-an-artifact.example" />);
    expect(screen.getByTestId("artifact-error-state").textContent).toContain(
      "Invalid artifact URL",
    );
    expect(screen.queryByTestId("artifact-preview-frame")).toBeNull();
  });

  it("renders sandboxed iframe with URI pill, sandbox badge, loading/ready/error transitions, and header actions", async () => {
    const onReload = vi.fn();
    const onCopyUrl = vi.fn();
    const onOpenExternal = vi.fn();
    const onToggleInspect = vi.fn();

    render(
      <ArtifactPreviewSurface
        url="artifact://billing-widget/index.html"
        title="Billing Widget"
        onReload={onReload}
        onCopyUrl={onCopyUrl}
        onOpenExternal={onOpenExternal}
        onToggleInspect={onToggleInspect}
      />,
    );

    const iframe = screen.getByTestId("artifact-preview-frame") as HTMLIFrameElement;
    expect(iframe.getAttribute("src")).toBe("artifact://billing-widget/index.html");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("title")).toBe("Billing Widget");

    expect(screen.getByTestId("artifact-uri-pill").textContent).toContain("artifact://");
    expect(screen.getByTestId("artifact-uri-pill").textContent).toContain("billing-widget");
    expect(screen.getByTestId("artifact-sandbox-badge").textContent).toContain("Sandboxed");

    // Starts in loading state until iframe fires load
    expect(screen.getByTestId("artifact-loading-state")).toBeTruthy();
    fireEvent.load(iframe);
    expect(screen.queryByTestId("artifact-loading-state")).toBeNull();

    // Copy, open, inspect, reload actions
    fireEvent.click(screen.getByTestId("artifact-copy-button"));
    await waitFor(() =>
      expect(onCopyUrl).toHaveBeenCalledWith("artifact://billing-widget/index.html"),
    );

    fireEvent.click(screen.getByTestId("artifact-open-button"));
    expect(onOpenExternal).toHaveBeenCalledWith("artifact://billing-widget/index.html");

    fireEvent.click(screen.getByTestId("artifact-inspect-button"));
    expect(onToggleInspect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("artifact-reload-button"));
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("artifact-loading-state")).toBeTruthy();

    // Error state on iframe error + retry resets to loading
    fireEvent.error(screen.getByTestId("artifact-preview-frame"));
    expect(screen.getByTestId("artifact-error-state").textContent).toContain(
      "Artifact failed to load",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByTestId("artifact-loading-state")).toBeTruthy();
  });
});
