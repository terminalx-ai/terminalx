import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "test-uuid" }));
vi.mock("expo-secure-store", () => {
  const store = new Map<string, string>();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
    getItemAsync: async (key: string) => store.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { store.set(key, value); },
    deleteItemAsync: async (key: string) => { store.delete(key); },
  };
});

import { CloudApi } from "../cloud/api";
import { registerCloudPushToken, unregisterCloudPushToken } from "../notifications/cloud-push";
import { canonicalHttpsOrigin, canonicalRelayCellUrl, DirectEndpointsSchema, isLanOrPrivateHost } from "../pairing/contracts";
import { AUTH_CONFIG } from "../auth/protocol";
import { CLEARTEXT_DENIED_DOMAINS, LAN_NETWORK_SECURITY_CONFIG_XML, stripDevUrlSchemes } from "../../plugins/security-hardening.js";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("S-46: redirect:'error', strict relay/direct URL schemas, and Android cleartext restriction", () => {
  it("sets redirect:'error' on CloudApi.request bearer-token fetches", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ organizations: [] }), { status: 200 }));
    const api = new CloudApi({
      origin: "https://api.terminalx.ai",
      accessToken: async () => "secret-bearer-token",
      fetch: fetcher as unknown as typeof fetch,
    });
    await api.organizations();
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("https://api.terminalx.ai/"),
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("sets redirect:'error' on cloud push register and unregister fetches", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 200 }));
    await registerCloudPushToken({
      origin: "https://api.terminalx.ai",
      accessToken: "secret-bearer",
      relayDeviceId: "dev-1",
      platform: "ios",
      pushToken: "apns-tok",
      fetchImpl: fetcher as unknown as typeof fetch,
    });
    await unregisterCloudPushToken({
      origin: "https://api.terminalx.ai",
      accessToken: "secret-bearer",
      relayDeviceId: "dev-1",
      platform: "ios",
      fetchImpl: fetcher as unknown as typeof fetch,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ redirect: "error" });
    }
  });

  it("requires https:/wss: origins for relay URLs and rejects insecure/non-HTTP schemes", () => {
    expect(canonicalHttpsOrigin("https://relay.terminalx.ai")).toBe(true);
    expect(canonicalHttpsOrigin("http://relay.terminalx.ai")).toBe(false);
    expect(canonicalHttpsOrigin("javascript:alert(1)")).toBe(false);
    expect(canonicalHttpsOrigin("https://user:pass@relay.terminalx.ai")).toBe(false);

    expect(canonicalRelayCellUrl("https://cell-1.relay.terminalx.ai")).toBe(true);
    expect(canonicalRelayCellUrl("wss://cell-1.relay.terminalx.ai")).toBe(true);
    expect(canonicalRelayCellUrl("http://cell-1.relay.terminalx.ai")).toBe(false);
    expect(canonicalRelayCellUrl("ws://cell-1.relay.terminalx.ai")).toBe(false);
    expect(canonicalRelayCellUrl("file:///etc/passwd")).toBe(false);
  });

  it("allows ws: direct endpoints ONLY for RFC1918/RFC6598/loopback/link-local/ULA/.local hosts and requires wss: otherwise", () => {
    expect(isLanOrPrivateHost("192.168.1.5")).toBe(true);
    expect(isLanOrPrivateHost("10.0.0.4")).toBe(true);
    expect(isLanOrPrivateHost("172.16.0.1")).toBe(true);
    expect(isLanOrPrivateHost("172.31.255.254")).toBe(true);
    expect(isLanOrPrivateHost("100.64.0.9")).toBe(true);
    expect(isLanOrPrivateHost("127.0.0.1")).toBe(true);
    expect(isLanOrPrivateHost("localhost")).toBe(true);
    expect(isLanOrPrivateHost("mac.local")).toBe(true);
    expect(isLanOrPrivateHost("[::1]")).toBe(true);
    expect(isLanOrPrivateHost("[fe80::1]")).toBe(true);
    expect(isLanOrPrivateHost("[fd12:3456::1]")).toBe(true);

    expect(isLanOrPrivateHost("172.32.0.1")).toBe(false);
    expect(isLanOrPrivateHost("8.8.8.8")).toBe(false);
    expect(isLanOrPrivateHost("example.com")).toBe(false);
    expect(isLanOrPrivateHost("evil.test")).toBe(false);

    expect(DirectEndpointsSchema.safeParse(["ws://192.168.1.2:6768", "ws://mac.local:6768", "wss://remote.example.com:443"]).success).toBe(true);
    expect(DirectEndpointsSchema.safeParse(["ws://example.com:6768"]).success).toBe(false);
    expect(DirectEndpointsSchema.safeParse(["ws://8.8.8.8:6768"]).success).toBe(false);
    expect(DirectEndpointsSchema.safeParse(["http://192.168.1.2:6768"]).success).toBe(false);
  });

  it("lets Android open every ws: direct endpoint the phone accepts, which a computer outside macOS offers by IP address only", () => {
    // Android's configuration names domains and cannot hold an address range: a base rule that refuses
    // cleartext would refuse each of these, whatever the phone's own check says.
    const offered = ["ws://192.168.1.2:6768", "ws://10.0.0.4:6768", "ws://172.20.1.9:6768", "ws://100.64.0.9:6768", "ws://169.254.3.4:6768", "ws://127.0.0.1:6768", "ws://studio.local:6768"];
    expect(DirectEndpointsSchema.safeParse(offered).success).toBe(true);
    const cleartext = androidCleartextRules(LAN_NETWORK_SECURITY_CONFIG_XML);
    for (const endpoint of offered) expect(cleartext.permits(new URL(endpoint).hostname), endpoint).toBe(true);

    const appJson = JSON.parse(fs.readFileSync(path.join(mobileRoot, "app.json"), "utf8")) as {
      expo: { plugins: unknown[] };
    };
    const buildProps = appJson.expo.plugins.find((entry) => Array.isArray(entry) && entry[0] === "expo-build-properties") as [string, { android?: { usesCleartextTraffic?: boolean } }] | undefined;
    expect(buildProps?.[1]?.android?.usesCleartextTraffic).toBe(cleartext.base);
  });

  it("enables iOS NSAllowsLocalNetworking for direct LAN ws: endpoints without disabling ATS globally", () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(mobileRoot, "app.json"), "utf8")) as {
      expo: { ios?: { infoPlist?: { NSAppTransportSecurity?: Record<string, unknown> } } };
    };
    const ats = appJson.expo.ios?.infoPlist?.NSAppTransportSecurity;
    expect(ats?.NSAllowsLocalNetworking).toBe(true);
    expect(ats?.NSAllowsArbitraryLoads).not.toBe(true);
  });

  it("refuses cleartext to TerminalX's own servers on Android, and the phone still refuses ws: to a public host", () => {
    const cleartext = androidCleartextRules(LAN_NETWORK_SECURITY_CONFIG_XML);
    const own = [AUTH_CONFIG.authorizeEndpoint, AUTH_CONFIG.sessionEndpoint, AUTH_CONFIG.refreshEndpoint, AUTH_CONFIG.logoutEndpoint, AUTH_CONFIG.accessCodeEndpoint];
    for (const endpoint of own) expect(cleartext.permits(new URL(endpoint).hostname), endpoint).toBe(false);
    for (const domain of CLEARTEXT_DENIED_DOMAINS) expect(cleartext.permits(`relay.${domain}`), domain).toBe(false);
    expect(DirectEndpointsSchema.safeParse(["ws://8.8.8.8:6768"]).success).toBe(false);
    expect(DirectEndpointsSchema.safeParse(["ws://login.terminalx.ai:6768"]).success).toBe(false);
  });
});

/** What a network security configuration says about cleartext, read as Android reads it: the most specific domain rule, else the base rule. */
function androidCleartextRules(xml: string): { base: boolean; permits(host: string): boolean } {
  const base = /<base-config cleartextTrafficPermitted="(true|false)"/.exec(xml)?.[1] === "true";
  const rules = [...xml.matchAll(/<domain-config cleartextTrafficPermitted="(true|false)">([\s\S]*?)<\/domain-config>/g)].flatMap((config) =>
    [...(config[2] ?? "").matchAll(/<domain includeSubdomains="(true|false)">([^<]+)<\/domain>/g)].map((domain) => ({ permitted: config[1] === "true", subdomains: domain[1] === "true", name: domain[2] ?? "" })));
  return {
    base,
    permits(host) {
      const matching = rules.filter((rule) => host === rule.name || (rule.subdomains && host.endsWith(`.${rule.name}`)));
      const closest = matching.sort((a, b) => b.name.length - a.name.length)[0];
      return closest ? closest.permitted : base;
    },
  };
}

describe("S-57: simulator route hooks guarded behind __DEV__ and dev URL scheme stripped in production iOS builds", () => {
  it("strips exp+terminalx-mobile from CFBundleURLTypes while preserving terminalx", () => {
    const plist = {
      CFBundleURLTypes: [
        { CFBundleURLSchemes: ["terminalx", "exp+terminalx-mobile"] },
        { CFBundleURLSchemes: ["exp+other-dev"] },
      ],
    };
    const stripped = stripDevUrlSchemes(plist);
    expect(stripped.CFBundleURLTypes).toEqual([{ CFBundleURLSchemes: ["terminalx"] }]);
  });

  it("guards Settings.get('openRoute') and Settings.get('openWorkspace') behind __DEV__ in app/_layout.tsx and app/(tabs)/cloud.tsx", () => {
    const layoutSrc = fs.readFileSync(path.join(mobileRoot, "app/_layout.tsx"), "utf8");
    const cloudSrc = fs.readFileSync(path.join(mobileRoot, "app/(tabs)/cloud.tsx"), "utf8");
    expect(layoutSrc).toMatch(/typeof __DEV__ === "undefined" \|\| !__DEV__/);
    expect(cloudSrc).toMatch(/typeof __DEV__ !== "undefined" && __DEV__/);
    expect(cloudSrc).toMatch(/typeof __DEV__ === "undefined" \|\| !__DEV__/);
  });
});
