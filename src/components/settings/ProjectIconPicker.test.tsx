import { cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/types/session";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const mocks = vi.hoisted(() => ({
  updateProject: vi.fn(),
  setProjectLogo: vi.fn(),
  detectProjectFavicons: vi.fn(),
  openDialog: vi.fn(),
  githubIdentity: null as { repo: string; login?: string } | null,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => mocks.openDialog(...args),
}));

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
}));

vi.mock("@/lib/sessions", () => ({
  updateProject: (...args: unknown[]) => mocks.updateProject(...args),
  setProjectLogo: (...args: unknown[]) => mocks.setProjectLogo(...args),
  useSessionStore: () => ({ projects: [], sessions: [], workspaces: {} }),
}));

vi.mock("@/lib/api", () => ({
  api: {
    detectProjectFavicons: (...args: unknown[]) => mocks.detectProjectFavicons(...args),
  },
  errorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
}));

vi.mock("@/lib/githubIdentity", () => ({
  useGithubIdentity: () => mocks.githubIdentity,
  githubAvatarUrl: (owner: string, size: number) => `https://github.com/${owner}.png?size=${size}`,
}));

const { ProjectIconPicker } = await import("./ProjectIconPicker");
const { ProjectGlyph } = await import("@/components/layout/ProjectRail");

const baseProject: Project = {
  path: "/repos/terminalx",
  name: "terminalx",
  kind: "git",
};

beforeEach(() => {
  mocks.updateProject.mockReset().mockResolvedValue(baseProject);
  mocks.setProjectLogo.mockReset().mockResolvedValue(baseProject);
  mocks.detectProjectFavicons.mockReset().mockResolvedValue([]);
  mocks.openDialog.mockReset().mockResolvedValue(null);
  mocks.githubIdentity = { repo: "procyonlabs/terminalx", login: "paresh" };
});

afterEach(cleanup);

describe("ProjectIconPicker (PRO-185)", () => {
  it("picks an icon from the searchable Icons tab, plus colour and mascot", async () => {
    render(<ProjectIconPicker project={baseProject} />);

    fireEvent.change(screen.getByLabelText("Search icons"), { target: { value: "rocket" } });
    fireEvent.click(screen.getByRole("button", { name: "Rocket" }));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        icon: { kind: "icon", id: "rocket" },
      }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "blue" }));
    await waitFor(() => expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", { color: "blue" }));

    fireEvent.click(screen.getByRole("radio", { name: "fox" }));
    await waitFor(() => expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", { mascot: "fox" }));
  });

  it("picks an emoji from the Emoji tab or via custom emoji input", async () => {
    render(<ProjectIconPicker project={baseProject} />);
    fireEvent.click(screen.getByRole("tab", { name: "Emoji" }));

    fireEvent.click(screen.getByRole("button", { name: "Emoji 🚀" }));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        icon: { kind: "emoji", value: "🚀" },
      }),
    );

    fireEvent.change(screen.getByLabelText("Custom emoji"), { target: { value: "🦉" } });
    fireEvent.click(screen.getByRole("button", { name: "Use" }));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        icon: { kind: "emoji", value: "🦉" },
      }),
    );
  });

  it("suggests detected repository favicons and the GitHub owner avatar on the Detected tab", async () => {
    mocks.detectProjectFavicons.mockResolvedValue([
      {
        relativePath: "public/favicon.png",
        path: "/repos/terminalx/public/favicon.png",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AAAA",
      },
    ]);
    render(<ProjectIconPicker project={baseProject} />);
    fireEvent.click(screen.getByRole("tab", { name: "Detected" }));

    const faviconButton = await screen.findByText("public/favicon.png");
    fireEvent.click(faviconButton);
    await waitFor(() =>
      expect(mocks.setProjectLogo).toHaveBeenCalledWith("/repos/terminalx", "/repos/terminalx/public/favicon.png"),
    );

    fireEvent.click(screen.getByText("procyonlabs"));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        icon: { kind: "github", owner: "procyonlabs" },
      }),
    );
  });

  it("uploads and removes a custom image on the Upload tab", async () => {
    mocks.openDialog.mockResolvedValue("/Users/dev/logo.png");
    const { rerender } = render(<ProjectIconPicker project={baseProject} />);
    fireEvent.click(screen.getByRole("tab", { name: "Upload" }));

    fireEvent.click(screen.getByRole("button", { name: /Choose image/ }));
    await waitFor(() => expect(mocks.setProjectLogo).toHaveBeenCalledWith("/repos/terminalx", "/Users/dev/logo.png"));

    rerender(<ProjectIconPicker project={{ ...baseProject, logo: "/home/.raccoon/logos/a.png" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove uploaded image" }));
    await waitFor(() => expect(mocks.setProjectLogo).toHaveBeenCalledWith("/repos/terminalx", null));
  });
});

describe("ProjectGlyph sizes and kinds (PRO-185)", () => {
  it.each([16, 20, 24])("renders emoji and Lucide icon cleanly at %dpx", (size) => {
    const emojiView = render(<ProjectGlyph project={{ ...baseProject, icon: { kind: "emoji", value: "🦀" } }} size={size} />);
    const emoji = emojiView.getByTestId("project-emoji");
    expect(emoji.textContent).toBe("🦀");
    expect(emoji.style.width).toBe(`${size}px`);
    emojiView.unmount();

    const iconView = render(<ProjectGlyph project={{ ...baseProject, color: "blue", icon: { kind: "icon", id: "rocket" } }} size={size} />);
    const svg = iconView.container.querySelector("svg")!;
    expect(svg).toBeTruthy();
    expect(svg.style.width).toBe(`${size}px`);
    iconView.unmount();
  });
});
