// @vitest-environment jsdom
import { cleanup, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { localProjectImages, projectImagePath } from "@/lib/projectImages";
import { Markdown } from "./Markdown";

vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "light" }) }));
vi.mock("@/lib/api", () => ({ api: { diffMediaContent: vi.fn() }, fs: {} }));
vi.mock("@/lib/editors", () => ({ openPanelImage: vi.fn() }));

const read = vi.mocked(api.diffMediaContent);
const show = (text: string, page = "README.md") => baseRender(
  <Markdown text={text} webLinksOnly remoteImages={false} projectImages={localProjectImages("/project", page)} />, { wrapper: TooltipProvider });

beforeEach(() => { read.mockReset(); read.mockResolvedValue({ data: "cGl4ZWw=", mime: "image/png" }); });
afterEach(cleanup);

describe("a project page's own pictures", () => {
  it("draws a Markdown picture, an HTML one and the one inside a <picture>, at the width the page asks for", async () => {
    show('<p align="center"><img src="icons/app.png" width="80" alt="App icon"></p>\n\n![Map](docs/map.png)\n\n<picture><source srcset="docs/dark.png"><img src="docs/light.png" alt="Window"></picture>');
    const icon = await screen.findByRole("button", { name: "View App icon" });
    expect(icon.getAttribute("src")).toBe("data:image/png;base64,cGl4ZWw=");
    expect(icon.getAttribute("width")).toBe("80");
    await screen.findByRole("button", { name: "View Map" });
    await screen.findByRole("button", { name: "View Window" });
    expect(read.mock.calls.map((call) => call[1]).sort()).toEqual(["docs/light.png", "docs/map.png", "icons/app.png"]);
    expect(document.body.textContent).not.toMatch(/blocked/i);
  });

  it("reads from the page's own folder", async () => {
    show("![Map](../assets/map%20one.png?raw=1)", "docs/guide.md");
    await waitFor(() => expect(read).toHaveBeenCalledWith("/project", "assets/map one.png", null));
  });

  it("never reads outside the project, and keeps remote pictures blocked", () => {
    const { container } = show('![up](../secret.png)\n\n![disk](file:///etc/secret.png)\n\n![web](https://pictures.example/a.png)\n\n<picture><img src="https://pictures.example/b.png" alt="wide"></picture>\n\n<img src="//pictures.example/c.png" alt="bare">\n\n<project-image path="made/up.png"></project-image>');
    expect(read).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("web (image blocked)")).toBeTruthy();
    expect(screen.getByText("wide (image blocked)")).toBeTruthy();
  });

  it("says which picture is missing, and never draws a file that is not one", async () => {
    read.mockResolvedValueOnce(null).mockResolvedValueOnce({ data: "eA==", mime: "application/pdf" });
    const { container } = show("![Gone](gone.png)\n\n![Paper](paper.pdf)");
    expect(await screen.findByText("Gone (picture not found)")).toBeTruthy();
    expect(await screen.findByText("Paper (picture not found)")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("shows a link to a project file as plain words, and leaves links to websites", () => {
    show('<a href="LICENSE">License</a> <a href="https://site.example/x">Site</a>');
    expect(screen.getByText("License")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[blocked]");
    expect(screen.getByRole("link", { name: "Site" })).toBeTruthy();
  });
});

it("names a path only inside the project", () => {
  expect(projectImagePath("/docs/a.png", "deep/page.md")).toBe("docs/a.png");
  expect(projectImagePath("./a.png#x", "deep/page.md")).toBe("deep/a.png");
  for (const src of ["", "..", "../../a.png", "..%2f..%2fa.png", "C:/a.png", "..\\a.png", "%5C%5Cserver%5Ca.png", "//server/a.png", "/%2Fserver/a.png", "data:image/png;base64,AA", "%E0%A4%A"])
    expect(projectImagePath(src, "deep/page.md"), src).toBeNull();
});
