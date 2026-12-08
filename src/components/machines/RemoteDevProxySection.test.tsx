import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: mocks.openExternalWebUrl }));

import {
  RemoteDevProxySection,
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
  it("formats localProxyUrl for active and fallback mappings", () => {
    expect(localProxyUrl(HTTP_MAPPING)).toBe("http://127.0.0.1:54321");
    expect(localProxyUrl(SOCKS_MAPPING)).toBe("socks5://127.0.0.1:55100");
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
    render(<RemoteDevProxySection />);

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

    render(<RemoteDevProxySection />);

    const rows = await screen.findAllByTestId("remote-dev-proxy-row");
    expect(rows).toHaveLength(2);

    // HTTP row has Copy, Open, and Stop
    const httpRow = rows[0];
    expect(within(httpRow).getByText(/http:\/\/127\.0\.0\.1:54321/)).toBeTruthy();
    fireEvent.click(within(httpRow).getByRole("button", { name: "Copy proxy URL for Vite" }));
    await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith("http://127.0.0.1:54321"));

    fireEvent.click(within(httpRow).getByRole("button", { name: "Open Vite in browser" }));
    await waitFor(() =>
      expect(mocks.openExternalWebUrl).toHaveBeenCalledWith("http://127.0.0.1:54321"),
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

  it("validates required upstream port for HTTP and starts new HTTP and SOCKS5 proxies", async () => {
    mocks.startRemoteDevProxy.mockResolvedValueOnce(HTTP_MAPPING);

    render(<RemoteDevProxySection />);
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

  it("shows an honest error message when listing proxies fails", async () => {
    mocks.listRemoteDevProxies.mockRejectedValueOnce(new Error("runtime offline"));
    render(<RemoteDevProxySection />);
    const alert = await screen.findByTestId("remote-dev-proxy-error");
    expect(alert.textContent).toContain("runtime offline");
  });
});
