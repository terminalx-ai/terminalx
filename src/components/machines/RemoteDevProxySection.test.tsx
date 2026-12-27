import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemotePortMapping } from "@/lib/remoteDevProxy";

const mocks = vi.hoisted(() => ({
  listRemoteDevProxies: vi.fn(),
  startRemoteDevProxy: vi.fn(),
  stopRemoteDevProxy: vi.fn(),
  copyText: vi.fn(async () => undefined),
  openExternalWebUrl: vi.fn(async () => undefined),
}));

vi.mock("@/lib/remoteDevProxy", () => ({
  listRemoteDevProxies: mocks.listRemoteDevProxies,
  startRemoteDevProxy: mocks.startRemoteDevProxy,
  stopRemoteDevProxy: mocks.stopRemoteDevProxy,
}));

const sessionStore = vi.hoisted(() => ({
  sessions: [
    { id: "sess-live", title: "Fix the login page", archived: false },
    { id: "sess-old", title: "Archived work", archived: true },
  ],
}));
vi.mock("@/lib/sessions", () => ({
  useSessionSelector: <T,>(select: (store: typeof sessionStore) => T) => select(sessionStore),
}));

vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("@/lib/externalUrl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/externalUrl")>()),
  openExternalWebUrl: mocks.openExternalWebUrl,
}));

import { validateExternalWebUrl } from "@/lib/externalUrl";
import {
  PROXY_POLL_MS,
  RemoteDevProxySection,
  isLoopbackHttpUrl,
  localProxyUrl,
  validateRemoteProxyDraft,
} from "./RemoteDevProxySection";

const HTTP_MAPPING: RemotePortMapping = {
  id: "sess-1:http:5173",
  sessionId: "sess-1",
  remoteHost: "dev-box",
  remotePort: 5173,
  localPort: 54321,
  protocol: "http",
  label: "Vite",
  state: { kind: "active", localAddr: "127.0.0.1:54321" },
};

const SOCKS_MAPPING: RemotePortMapping = {
  id: "desktop:socks5:1080",
  sessionId: "desktop",
  remoteHost: "build-vm",
  remotePort: 1080,
  localPort: 55100,
  protocol: "socks5",
  state: { kind: "unhealthy", reason: "upstream tunnel reset" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listRemoteDevProxies.mockResolvedValue([]);
});

afterEach(cleanup);

describe("RemoteDevProxySection pure helpers", () => {
  it("formats localProxyUrl and verifies loopback HTTP URLs against real validateExternalWebUrl", () => {
    const httpUrl = localProxyUrl(HTTP_MAPPING);
    expect(httpUrl).toBe("http://127.0.0.1:54321");
    expect(localProxyUrl(SOCKS_MAPPING)).toBe("socks5://127.0.0.1:55100");

    // Loopback HTTP URL requires { allowHttp: true } for real validateExternalWebUrl
    expect(validateExternalWebUrl(httpUrl)).toBeNull();
    expect(validateExternalWebUrl(httpUrl, { allowHttp: true })).toBe("http://127.0.0.1:54321/");

    expect(isLoopbackHttpUrl("http://127.0.0.1:54321")).toBe(true);
    expect(isLoopbackHttpUrl("http://localhost:3000")).toBe(true);
    expect(isLoopbackHttpUrl("http://[::1]:54321")).toBe(true);
    expect(isLoopbackHttpUrl("http://192.168.1.50:54321")).toBe(false);
    expect(isLoopbackHttpUrl("https://127.0.0.1:54321")).toBe(false);
    expect(isLoopbackHttpUrl("socks5://127.0.0.1:1080")).toBe(false);
  });

  it("rejects whitespace or control characters in remoteHost and sessionId", () => {
    const badHost = validateRemoteProxyDraft({
      sessionId: "desktop",
      remoteHost: "dev box",
      remotePort: "5173",
      protocol: "http",
      localUpstreamPort: "15173",
      label: "",
    });
    expect(badHost.ok).toBe(false);

    const badSession = validateRemoteProxyDraft({
      sessionId: "desk\ntop",
      remoteHost: "dev-box",
      remotePort: "5173",
      protocol: "http",
      localUpstreamPort: "15173",
      label: "",
    });
    expect(badSession.ok).toBe(false);
  });

  it("validates HTTP requires localUpstreamPort while SOCKS5 allows omitting it", () => {
    const missingUpstream = validateRemoteProxyDraft({
      sessionId: "desktop",
      remoteHost: "dev-box",
      remotePort: "5173",
      protocol: "http",
      localUpstreamPort: "",
      label: "Vite",
    });
    expect(missingUpstream.ok).toBe(false);

    const validHttp = validateRemoteProxyDraft({
      sessionId: "desktop",
      remoteHost: "dev-box",
      remotePort: "5173",
      protocol: "http",
      localUpstreamPort: "15173",
      label: "Vite",
    });
    expect(validHttp).toEqual({
      ok: true,
      input: {
        sessionId: "desktop",
        remoteHost: "dev-box",
        remotePort: 5173,
        protocol: "http",
        localUpstreamPort: 15173,
        label: "Vite",
      },
    });

    const validSocks = validateRemoteProxyDraft({
      sessionId: "desktop",
      remoteHost: "dev-box",
      remotePort: "1080",
      protocol: "socks5",
      localUpstreamPort: "",
      label: "",
    });
    expect(validSocks).toEqual({
      ok: true,
      input: {
        sessionId: "desktop",
        remoteHost: "dev-box",
        remotePort: 1080,
        protocol: "socks5",
      },
    });
  });
});

describe("RemoteDevProxySection UI", () => {
  it("renders empty state when no proxies are running and refreshes on demand", async () => {
    render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);

    expect(await screen.findByTestId("remote-dev-proxy-empty")).toBeTruthy();
    expect(mocks.listRemoteDevProxies).toHaveBeenCalledTimes(1);

    mocks.listRemoteDevProxies.mockResolvedValueOnce([HTTP_MAPPING]);
    fireEvent.click(screen.getByRole("button", { name: "Refresh remote dev proxies" }));

    const row = await screen.findByTestId("remote-dev-proxy-row");
    expect(within(row).getByText("Vite")).toBeTruthy();
    expect(within(row).getByText("Active")).toBeTruthy();
  });

  it("renders active HTTP and unhealthy SOCKS5 proxies with Copy, Open, and Stop actions", async () => {
    mocks.listRemoteDevProxies.mockResolvedValueOnce([HTTP_MAPPING, SOCKS_MAPPING]);
    mocks.stopRemoteDevProxy.mockResolvedValueOnce(true);

    render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);

    const rows = await screen.findAllByTestId("remote-dev-proxy-row");
    expect(rows).toHaveLength(2);

    // HTTP row has Copy, Open (with allowHttp: true), tooltip on target line, and Stop
    const httpRow = rows[0];
    const detail = within(httpRow).getByText(/http:\/\/127\.0\.0\.1:54321/);
    expect(detail.parentElement!.getAttribute("title")).toContain("dev-box:5173");
    fireEvent.click(within(httpRow).getByRole("button", { name: "Copy proxy URL for Vite" }));
    await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith("http://127.0.0.1:54321"));

    fireEvent.click(within(httpRow).getByRole("button", { name: "Open Vite in browser" }));
    await waitFor(() =>
      expect(mocks.openExternalWebUrl).toHaveBeenCalledWith("http://127.0.0.1:54321", {
        allowHttp: true,
      }),
    );

    // SOCKS5 unhealthy row shows reason and omits Open button
    const socksRow = rows[1];
    expect(within(socksRow).getByText("upstream tunnel reset")).toBeTruthy();
    expect(within(socksRow).queryByRole("button", { name: /Open .* in browser/ })).toBeNull();

    // Stop HTTP proxy removes it from the list
    fireEvent.click(within(httpRow).getByRole("button", { name: "Stop proxy Vite" }));
    await waitFor(() => expect(mocks.stopRemoteDevProxy).toHaveBeenCalledWith("sess-1:http:5173"));
    await waitFor(() => expect(screen.getAllByTestId("remote-dev-proxy-row")).toHaveLength(1));
  });

  it("refuses to open non-loopback proxy URLs and tracks concurrent Stop requests independently", async () => {
    const nonLoopback: RemotePortMapping = {
      ...HTTP_MAPPING,
      id: "sess-1:http:remote:5173",
      label: "Remote",
      state: { kind: "active", localAddr: "192.168.1.50:54321" },
    };
    const secondHttp: RemotePortMapping = {
      ...HTTP_MAPPING,
      id: "sess-1:http:dev-box:3000",
      remotePort: 3000,
      localPort: 54322,
      label: "API",
      state: { kind: "active", localAddr: "127.0.0.1:54322" },
    };
    mocks.listRemoteDevProxies.mockResolvedValueOnce([nonLoopback, secondHttp]);

    let resolveFirst!: (value: boolean) => void;
    let resolveSecond!: (value: boolean) => void;
    mocks.stopRemoteDevProxy
      .mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveSecond = resolve; }));

    render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);
    const rows = await screen.findAllByTestId("remote-dev-proxy-row");

    // Non-loopback URL is blocked before openExternalWebUrl is invoked
    fireEvent.click(within(rows[0]).getByRole("button", { name: "Open Remote in browser" }));
    expect(mocks.openExternalWebUrl).not.toHaveBeenCalled();
    expect(await screen.findByTestId("remote-dev-proxy-error")).toBeTruthy();

    // Clicking Stop on both rows concurrently keeps both Stop buttons disabled
    const stopFirst = within(rows[0]).getByRole("button", { name: "Stop proxy Remote" }) as HTMLButtonElement;
    const stopSecond = within(rows[1]).getByRole("button", { name: "Stop proxy API" }) as HTMLButtonElement;
    fireEvent.click(stopFirst);
    fireEvent.click(stopSecond);
    expect(stopFirst.disabled).toBe(true);
    expect(stopSecond.disabled).toBe(true);

    resolveFirst(true);
    await waitFor(() => expect(screen.getAllByTestId("remote-dev-proxy-row")).toHaveLength(1));
    expect((screen.getByRole("button", { name: "Stop proxy API" }) as HTMLButtonElement).disabled).toBe(true);

    resolveSecond(true);
    expect(await screen.findByTestId("remote-dev-proxy-empty")).toBeTruthy();
  });

  it("validates required upstream port for HTTP and starts new HTTP and SOCKS5 proxies", async () => {
    mocks.startRemoteDevProxy.mockResolvedValueOnce(HTTP_MAPPING);

    render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);
    await screen.findByTestId("remote-dev-proxy-empty");

    fireEvent.click(screen.getByRole("button", { name: /New proxy/i }));
    const form = screen.getByTestId("remote-dev-proxy-form");

    fireEvent.change(within(form).getByLabelText("Remote host"), { target: { value: "dev-box" } });
    fireEvent.change(within(form).getByLabelText("Remote port"), { target: { value: "5173" } });
    fireEvent.click(within(form).getByRole("button", { name: "Start proxy" }));

    expect(screen.getByTestId("remote-dev-proxy-form-error").textContent).toMatch(
      /local upstream port/i,
    );
    expect(mocks.startRemoteDevProxy).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText("Local upstream port"), {
      target: { value: "15173" },
    });
    fireEvent.change(within(form).getByLabelText("Proxy label"), { target: { value: "Vite" } });
    fireEvent.click(within(form).getByRole("button", { name: "Start proxy" }));

    await waitFor(() =>
      expect(mocks.startRemoteDevProxy).toHaveBeenCalledWith({
        sessionId: "desktop",
        remoteHost: "dev-box",
        remotePort: 5173,
        protocol: "http",
        localUpstreamPort: 15173,
        label: "Vite",
      }),
    );
    expect(await screen.findByText("Vite")).toBeTruthy();

    // Open form again and create a SOCKS5 proxy without upstream port
    const createdSocks: RemotePortMapping = {
      id: "desktop:socks5:1080",
      sessionId: "desktop",
      remoteHost: "build-vm",
      remotePort: 1080,
      localPort: 55101,
      protocol: "socks5",
      state: { kind: "active", localAddr: "127.0.0.1:55101" },
    };
    mocks.startRemoteDevProxy.mockResolvedValueOnce(createdSocks);

    fireEvent.click(screen.getByRole("button", { name: /New proxy/i }));
    const socksForm = screen.getByTestId("remote-dev-proxy-form");
    fireEvent.click(within(socksForm).getByRole("radio", { name: "SOCKS5" }));
    fireEvent.change(within(socksForm).getByLabelText("Remote host"), {
      target: { value: "build-vm" },
    });
    fireEvent.change(within(socksForm).getByLabelText("Remote port"), {
      target: { value: "1080" },
    });
    fireEvent.click(within(socksForm).getByRole("button", { name: "Start proxy" }));

    await waitFor(() =>
      expect(mocks.startRemoteDevProxy).toHaveBeenLastCalledWith({
        sessionId: "desktop",
        remoteHost: "build-vm",
        remotePort: 1080,
        protocol: "socks5",
      }),
    );
  });

  it("picks the proxy's session from the real sessions instead of a typed id", async () => {
    mocks.startRemoteDevProxy.mockResolvedValueOnce({ ...HTTP_MAPPING, sessionId: "sess-live" });
    render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);
    await screen.findByTestId("remote-dev-proxy-empty");
    fireEvent.click(screen.getByRole("button", { name: /New proxy/i }));
    const form = screen.getByTestId("remote-dev-proxy-form");
    expect(within(form).queryByRole("textbox", { name: "Session ID" })).toBeNull();
    const picker = within(form).getByRole("combobox", { name: "Session" }) as HTMLSelectElement;
    const options = [...picker.options].map((option) => [option.value, option.textContent]);
    expect(options).toEqual([
      ["desktop", "This computer (no session)"],
      ["sess-live", "Fix the login page"],
    ]);
    fireEvent.change(picker, { target: { value: "sess-live" } });
    fireEvent.change(within(form).getByLabelText("Remote host"), { target: { value: "dev-box" } });
    fireEvent.change(within(form).getByLabelText("Local upstream port"), { target: { value: "15173" } });
    fireEvent.click(within(form).getByRole("button", { name: "Start proxy" }));
    await waitFor(() =>
      expect(mocks.startRemoteDevProxy).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess-live" })),
    );
  });

  it("keeps the proxies' state fresh while shown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.listRemoteDevProxies.mockResolvedValueOnce([HTTP_MAPPING]);
      render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);
      expect(within(await screen.findByTestId("remote-dev-proxy-row")).getByText("Active")).toBeTruthy();
      mocks.listRemoteDevProxies.mockResolvedValue([{ ...HTTP_MAPPING, state: { kind: "unhealthy", reason: "tunnel reset" } }]);
      await vi.advanceTimersByTimeAsync(PROXY_POLL_MS);
      await waitFor(() => expect(within(screen.getByTestId("remote-dev-proxy-row")).queryByText("Active")).toBeNull());
      expect(mocks.listRemoteDevProxies.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an honest error message when listing proxies fails", async () => {
    mocks.listRemoteDevProxies.mockRejectedValueOnce(new Error("runtime offline"));
    render(<TooltipProvider><RemoteDevProxySection /></TooltipProvider>);
    const alert = await screen.findByTestId("remote-dev-proxy-error");
    expect(alert.textContent).toContain("runtime offline");
  });
});
