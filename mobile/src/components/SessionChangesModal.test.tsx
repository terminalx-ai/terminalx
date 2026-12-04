// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { hostWorkspaceRpcClient, SessionChangesModal } from "./SessionChangesModal";
import { SessionHeader } from "../ui/SessionChrome";

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel }: { children?: ReactNode; accessibilityLabel?: string }) => (
    <div aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Platform: { OS: "ios", select: ({ default: fallback }: Record<string, string>) => fallback },
    useColorScheme: () => "dark",
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => (visible ? <div role="dialog">{children}</div> : null),
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState }: any) => (
      <button
        type="button"
        role={accessibilityRole === "tab" ? "tab" : "button"}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityState?.selected}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    FlatList: ({ data, renderItem }: any) => (
      <div>{(data ?? []).map((item: unknown, index: number) => <div key={index}>{renderItem({ item, index })}</div>)}</div>
    ),
  };
});

vi.mock("../ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette: {
      page: "#111113",
      card: "#1a1a1d",
      raised: "#212124",
      selected: "#2c2c30",
      ink: "#f2f2f3",
      muted: "#a0a0a6",
      faint: "#6b6b72",
      accent: "#e3b45e",
      accentInk: "#1a1204",
      success: "#55b979",
      warning: "#d6a744",
      info: "#5b8def",
      danger: "#db695f",
      border: "#333338",
      terminal: "#050506",
    },
  }),
}));

vi.mock("../ui/glass", () => ({
  GlassIconButton: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button type="button" aria-label={label} onClick={onPress} />
  ),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === label || el.textContent === label,
  );

describe("SessionChangesModal & SessionHeader wiring (PRO-609)", () => {
  it("opens from SessionHeader 'Changes / Files' action and renders DiffViewer wired to workspaceGit", async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "git.repositories") {
        return { ok: true as const, value: { repositories: [{ repo: ".", branch: "main", head: "abc123", remote: null, defaultBranch: "main" }] } };
      }
      if (method === "git.workingChanges") {
        return {
          ok: true as const,
          value: {
            head: "abc123",
            truncated: false,
            files: [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 1 }],
          },
        };
      }
      if (method === "git.fileContents" && params?.path === "src/app.ts") {
        return {
          ok: true as const,
          value: { before: "const mode = 'old';\n", after: "const mode = 'new';\n" },
        };
      }
      return { ok: false as const, refusal: { code: "method_not_found", message: `Unexpected ${method}` } };
    });

    const client = hostWorkspaceRpcClient({ request });
    const onChanges = vi.fn();

    await act(async () => {
      root.render(
        <SessionHeader
          title="feature/mobile-diff"
          subtitle="TerminalX"
          onBack={vi.fn()}
          onView={vi.fn()}
          onChanges={onChanges}
        />,
      );
    });

    const trigger = button("Changes / Files");
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    expect(onChanges).toHaveBeenCalledOnce();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feature/mobile-diff"
          client={client}
          worktree="feature/mobile-diff"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("src/app.ts");
      expect(container.textContent).toContain("const mode = 'new';");
    });

    expect(request).toHaveBeenCalledWith("git.workingChanges", { repo: "." });
    expect(request).toHaveBeenCalledWith("git.fileContents", { path: "src/app.ts", base: "abc123", repo: "." });
  });

  it("browses workspace directories and views file contents via workspaceFiles in the Files tab", async () => {
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "git.repositories") return { repositories: [{ repo: "." }] };
      if (method === "git.workingChanges") return { head: "HEAD", truncated: false, files: [] };
      if (method === "fs.list" && params?.path === "") {
        return {
          path: "",
          truncated: false,
          entries: [
            { name: "src", path: "src", kind: "directory", size: 0, modifiedMs: null },
            { name: "README.md", path: "README.md", kind: "file", size: 22, modifiedMs: null },
          ],
        };
      }
      if (method === "fs.read" && params?.path === "README.md") {
        const content = "# TerminalX Mobile\n";
        return {
          path: "README.md",
          size: Buffer.byteLength(content, "utf8"),
          version: "v1",
          offset: 0,
          eof: true,
          etag: "e1",
          binary: false,
          mediaType: null,
          dataB64: Buffer.from(content, "utf8").toString("base64"),
        };
      }
      throw new Error(`Unexpected ${method}`);
    });
    const client = { call } as unknown as WorkspaceRpcClient;

    await act(async () => {
      root.render(
        <SessionChangesModal visible title="demo" client={client} onClose={vi.fn()} />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("No uncommitted changes.");
    });

    await act(async () => button("Files")!.click());
    await vi.waitFor(() => {
      expect(button("Open folder src")).toBeDefined();
      expect(button("Open file README.md")).toBeDefined();
    });

    await act(async () => button("Open file README.md")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("# TerminalX Mobile");
    });

    await act(async () => button("Back to files")!.click());
    await vi.waitFor(() => {
      expect(button("Open file README.md")).toBeDefined();
    });
  });

  it("handles RPC refusal cleanly via hostWorkspaceRpcClient", async () => {
    const client = hostWorkspaceRpcClient({
      request: async () => ({ ok: false, refusal: { code: "forbidden", message: "Permission denied" } }),
    });
    await expect(client.call("git.workingChanges", { repo: "." })).rejects.toThrow("Permission denied");
  });
});
