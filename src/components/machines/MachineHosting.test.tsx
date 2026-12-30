// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { CREATE_NON_ROOT_USER_COMMAND, SANDBOX_CLAUDE_SETTINGS_SNIPPET, claudeRootModeHint, listeningText } from "@/lib/machineListen";
import type { MachineListenStatus, MachineRunsAs } from "@/types/machines";
import { MachineHosting } from "./MachineHosting";
import { MachinePageHosting } from "./MachinePageHosting";
import { sshExampleHost } from "./RootClaudeNotice";

afterEach(cleanup);

function status(over: Partial<MachineListenStatus> = {}): MachineListenStatus {
  return { choice: "relay", chosen: true, addresses: [], allowPublic: false, askPublic: false, refusedPublicAt: null, ...over };
}
const DEV: MachineRunsAs = { user: "dev", root: false, passwordlessSudo: false };

describe("where a machine listens (PRO-487)", () => {
  it("says what each choice opens and the addresses bound now", () => {
    expect(listeningText(status())).toBe("No port is open.");
    expect(listeningText(status({ choice: "tailscale" }))).toBe("No port is open: it has no address of that kind right now.");
    expect(listeningText(status({ choice: "lan", addresses: ["192.168.1.20:6768", "100.93.49.78:6768"] }))).toBe("Listening on 192.168.1.20:6768 and 100.93.49.78:6768.");
    expect(listeningText(status({ choice: "all", addresses: ["0.0.0.0:6768"] }))).toBe("Listening on every interface, port 6768.");
  });

  it("offers the four choices, and never carries public callers over to another choice", () => {
    const onChange = vi.fn();
    render(<MachineHosting name="dev-server" status={status({ choice: "all", addresses: ["0.0.0.0:6768"], allowPublic: true })} runsAs={DEV} busy={false} onChange={onChange} />);
    const choices = screen.getByRole("radiogroup", { name: "Where dev-server listens" });
    expect(within(choices).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Relay only", "Tailscale", "Local network", "All interfaces"]);
    expect(screen.getByTestId("machine-hosting-listening").textContent).toContain("public ones included");
    fireEvent.click(within(choices).getByRole("radio", { name: "Local network" }));
    expect(onChange).toHaveBeenLastCalledWith("lan", false);
    // Public callers are their own, explicit switch under All interfaces.
    fireEvent.click(screen.getByRole("checkbox", { name: "Answer callers from public addresses" }));
    expect(onChange).toHaveBeenLastCalledWith("all", false);
  });

  it("asks once about a public address from before the setting: keep it, or close it", () => {
    const onChange = vi.fn();
    render(<MachineHosting name="dev-server" status={status({ choice: "all", chosen: false, addresses: ["0.0.0.0:6768"], askPublic: true })} runsAs={DEV} busy={false} onChange={onChange} />);
    const ask = screen.getByTestId("machine-hosting-ask-public");
    expect(ask.textContent).toContain("callers from public addresses are refused until you decide");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep the public address" }));
    expect(onChange).toHaveBeenLastCalledWith("all", true);
    fireEvent.click(within(ask).getByRole("button", { name: "Close it" }));
    expect(onChange).toHaveBeenLastCalledWith("lan", false);
    cleanup();
    render(<MachineHosting name="dev-server" status={status({ choice: "lan", addresses: ["192.168.1.20:6768"] })} runsAs={DEV} busy={false} onChange={onChange} />);
    expect(screen.queryByTestId("machine-hosting-ask-public")).toBeNull();
  });

  it("says it runs as root, and whether its user has passwordless sudo", () => {
    const { rerender } = render(<MachineHosting name="dev-server" status={status()} runsAs={{ user: "root", root: true, passwordlessSudo: null }} busy={false} />);
    const runs = () => screen.getByTestId("machine-hosting-runs-as");
    expect(runs().textContent).toBe("Runs as root. Every paired computer and every agent on it acts as root.");
    expect(runs().dataset.root).toBe("true");
    rerender(<MachineHosting name="dev-server" status={status()} runsAs={{ user: "dev", root: false, passwordlessSudo: true }} busy={false} />);
    expect(runs().textContent).toBe("Runs as dev · Passwordless sudo: paired computers and agents can become root.");
    rerender(<MachineHosting name="dev-server" status={status()} runsAs={DEV} busy={false} />);
    expect(runs().textContent).toBe("Runs as dev · No passwordless sudo.");
    // Shown only: no control without the right to change it.
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("shows the Claude root Full access notice with expandable non-root snippet and respects sandbox opt-in", () => {
    const { rerender } = render(
      <MachineHosting
        name="prod-vps"
        status={status()}
        runsAs={{ user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "auto" }}
        busy={false}
      />,
    );
    const notice = screen.getByTestId("machine-root-claude-notice");
    expect(notice.textContent).toContain("Claude Code won’t use Full access as root");
    expect(screen.queryByTestId("machine-root-claude-notice-guide")).toBeNull();

    fireEvent.click(screen.getByTestId("machine-root-claude-notice-toggle"));
    const guide = screen.getByTestId("machine-root-claude-notice-guide");
    expect(guide.textContent).toContain(CREATE_NON_ROOT_USER_COMMAND);
    expect(guide.textContent).toContain("dev@prod-vps");
    expect(guide.textContent).toContain(SANDBOX_CLAUDE_SETTINGS_SNIPPET);

    // When Claude settings also disable Auto mode, the summary says so.
    rerender(
      <MachineHosting
        name="prod-vps"
        status={status()}
        runsAs={{ user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "manual" }}
        busy={false}
      />,
    );
    expect(screen.getByTestId("machine-root-claude-notice").textContent).toContain("Auto mode is disabled");

    // When the host owner declared IS_SANDBOX=1, no refusal notice is shown.
    rerender(
      <MachineHosting
        name="prod-vps"
        status={status()}
        runsAs={{ user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "allowed" }}
        busy={false}
      />,
    );
    expect(screen.queryByTestId("machine-root-claude-notice")).toBeNull();

    // Non-root hosts never show the root notice.
    rerender(<MachineHosting name="prod-vps" status={status()} runsAs={DEV} busy={false} />);
    expect(screen.queryByTestId("machine-root-claude-notice")).toBeNull();
  });

  it("falls back to dev@your-server for display labels with spaces and extracts hosts from SSH targets", () => {
    expect(sshExampleHost("This Mac")).toBe("your-server");
    expect(sshExampleHost("Build Server")).toBe("your-server");
    expect(sshExampleHost(null)).toBe("your-server");
    expect(sshExampleHost("-oProxyCommand=evil")).toBe("your-server");
    expect(sshExampleHost("root@203.0.113.10:2222")).toBe("203.0.113.10");
    expect(sshExampleHost("prod-box")).toBe("prod-box");

    render(
      <MachineHosting
        name="This Mac"
        sshHost={null}
        status={status()}
        runsAs={{ user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "auto" }}
        busy={false}
      />,
    );
    fireEvent.click(screen.getByTestId("machine-root-claude-notice-toggle"));
    const guide = screen.getByTestId("machine-root-claude-notice-guide");
    expect(guide.textContent).toContain("dev@your-server");
    expect(guide.textContent).not.toContain("dev@This Mac");
  });

  it("derives Claude mode-picker hints only for Claude on root servers without a declared sandbox", () => {
    const rootAuto: MachineRunsAs = { user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "auto" };
    const rootManual: MachineRunsAs = { user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "manual" };
    const rootAllowed: MachineRunsAs = { user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "allowed" };
    const rootLegacy: MachineRunsAs = { user: "root", root: true, passwordlessSudo: null };

    expect(claudeRootModeHint(rootAuto, "claude")).toContain("Runs in Auto mode");
    expect(claudeRootModeHint(rootLegacy, "claude")).toContain("Runs in Auto mode");
    expect(claudeRootModeHint(rootManual, "claude")).toContain("Ask every time");
    expect(claudeRootModeHint(rootAllowed, "claude")).toBeNull();
    expect(claudeRootModeHint(rootAuto, "codex")).toBeNull();
    expect(claudeRootModeHint(DEV, "claude")).toBeNull();
  });
});

describe("Listening and privileges on a machine's page (PRO-487)", () => {
  function client(described: Record<string, unknown>, setListen: (params: Record<string, unknown>) => unknown = (params) => ({ listen: status({ choice: params.listen as "lan", addresses: ["192.168.1.20:6768"] }) })) {
    const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "machine.describe") return described;
      if (method === "machine.setListen") return setListen(params);
      throw new Error(`unexpected ${method}`);
    });
    return { call, rpc: { call } as unknown as WorkspaceRpcClient };
  }

  it("reads machine.describe, and changes the choice with machine.setListen", async () => {
    const { call, rpc } = client({ listen: status({ choice: "all", chosen: false, addresses: ["0.0.0.0:6768"], askPublic: true }), runsAs: { user: "root", root: true, passwordlessSudo: null } });
    render(<MachinePageHosting name="dev-server" client={rpc} connected manage />);
    const section = await screen.findByTestId("machine-hosting");
    expect(section.dataset.listen).toBe("all");
    expect(screen.getByTestId("machine-hosting-runs-as").textContent).toContain("Runs as root");
    fireEvent.click(screen.getByRole("button", { name: "Close it" }));
    await waitFor(() => expect(screen.getByTestId("machine-hosting").dataset.listen).toBe("lan"));
    expect(call).toHaveBeenCalledWith("machine.setListen", { listen: "lan", allowPublic: false });
    expect(screen.queryByTestId("machine-hosting-ask-public")).toBeNull();
  });

  it("shows the machine's refusal, and offers no control to a computer that may not manage it", async () => {
    const refusing = client({ listen: status({ choice: "lan", addresses: ["192.168.1.20:6768"] }), runsAs: DEV }, () => {
      throw new Error("dev-server is not registered with the relay, so Relay only would leave it unreachable.");
    });
    const { unmount } = render(<MachinePageHosting name="dev-server" client={refusing.rpc} connected manage />);
    fireEvent.click(within(await screen.findByRole("radiogroup")).getByRole("radio", { name: "Relay only" }));
    expect((await screen.findByRole("alert")).textContent).toContain("would leave it unreachable");
    expect(screen.getByTestId("machine-hosting").dataset.listen).toBe("lan");
    unmount();
    render(<MachinePageHosting name="dev-server" client={refusing.rpc} connected manage={false} />);
    await screen.findByTestId("machine-hosting");
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("says so for an older runtime, and waits for a connection", async () => {
    const older = client({ name: "dev-server" });
    const { unmount } = render(<MachinePageHosting name="dev-server" client={older.rpc} connected manage />);
    expect((await screen.findByText("dev-server runs a TerminalX that does not say where it listens.")).tagName).toBe("P");
    unmount();
    render(<MachinePageHosting name="dev-server" client={null} connected={false} manage />);
    expect(screen.getByText("Shown once dev-server is connected.")).toBeTruthy();
  });
});
