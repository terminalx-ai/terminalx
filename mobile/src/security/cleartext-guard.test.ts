import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * S-46 guard. Android's network security configuration cannot name address
 * ranges, so cleartext stays permitted there for LAN pairing, and what keeps
 * the app off cleartext to public hosts is the code: every network call goes
 * through a module that pins its URL to `https:`/`wss:`, or to a LAN address
 * checked by `DirectEndpointUrlSchema`. A new raw network call, or a new
 * `http://` or `ws://` URL, fails here until it is reviewed and listed below.
 */
const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCANNED = ["src", "app", "modules"];

const PATTERNS: Record<string, RegExp> = {
  // A call, or the global passed as a default (`?? fetch`, `= fetch`); `typeof fetch` types are not uses.
  fetch: /(?<![\w.$])fetch\s*\(|(?:\?\?|=)\s*fetch(?![\w$])/g,
  // Through an object: `globalThis.fetch(`, `window.fetch(`, `self["fetch"](`, `x?.fetch(`.
  memberFetch: /\.\s*fetch\s*\(|\[\s*["'`]fetch["'`]\s*\]/g,
  // A construction, or the global passed as a default (`?? WebSocket`, `= WebSocket`); `typeof WebSocket` types are not uses.
  webSocket: /new\s+WebSocket\s*\(|(?:\?\?|=)\s*WebSocket(?![\w$])/g,
  xhr: /\bXMLHttpRequest\b/g,
  eventSource: /\bnew\s+EventSource\b/g,
  ws: /\bws:\/\//gi,
  http: /\bhttp:\/\//gi,
};

/** Reviewed uses, by file, with how many of each. Each says why its URL cannot be cleartext to a public host. */
const VETTED: Record<string, Partial<Record<keyof typeof PATTERNS, number>>> = {
  // `AUTH_CONFIG` endpoints: `https://login.terminalx.ai`.
  "src/auth/protocol.ts": { fetch: 4 },
  // `origin` is the account origin from `AUTH_CONFIG`.
  "src/cloud/api.ts": { fetch: 1 },
  // `relay.cellUrl` passes `canonicalRelayCellUrl`; the protocol is forced to `wss:`.
  "src/cloud/link.ts": { webSocket: 1 },
  // `prSync.fetch` is the host's `git fetch` over the encrypted host connection, not a request from the phone.
  "src/components/pr/GitSyncBar.tsx": { memberFetch: 1 },
  // Declares the `git fetch` host call that `GitSyncBar` makes; no request from the phone.
  "src/data/use-pr-sync.ts": { fetch: 1 },
  // Origin of `AUTH_CONFIG.sessionEndpoint`.
  "src/notifications/cloud-push.ts": { fetch: 2 },
  // Origin of `AUTH_CONFIG.sessionEndpoint`.
  "src/pairing/account-client.ts": { fetch: 1 },
  // `relay.directorUrl` passes `canonicalHttpsOrigin`.
  "src/pairing/pair.ts": { fetch: 1 },
  // Resolved against `AUTH_CONFIG.sessionEndpoint`.
  "src/support/api.ts": { fetch: 1 },
  // `host.relay.directorUrl` passes `canonicalHttpsOrigin`.
  "src/transport/connection.ts": { fetch: 1 },
  // The placeholder endpoint `ws://127.0.0.1:0`, filtered out before any dial.
  "src/transport/direct-endpoints.ts": { ws: 1 },
  // Opens only the URL `RelayClient` passes: a direct endpoint from `directEndpoints()` (`DirectEndpointUrlSchema`),
  // or a relay socket forced to `wss:`. Adds no URL of its own; the iOS native socket takes the same URL.
  "src/transport/websocket-factory.ts": { webSocket: 1 },
  // Compares a bare `www.` label with its autolink; links open in the system browser, not the app's network stack.
  "src/ui/LinkedText.tsx": { http: 2 },
};

/** The exact cleartext URL text each vetted file may hold: a changed URL fails as surely as a new one. */
const CLEARTEXT_URLS: Record<string, string[]> = {
  "src/transport/direct-endpoints.ts": ["ws://127.0.0.1:0"],
  "src/ui/LinkedText.tsx": ["http://www....", "http://${label.toLowerCase("],
};
const CLEARTEXT_URL = /\b(?:ws|http):\/\/[^\s"'`)]*/gi;

function sourceFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.(ts|tsx|js|jsx)$/.test(entry.name) && !/\.test\.(ts|tsx|js|jsx)$/.test(entry.name) ? [full] : [];
  });
}

function networkUses(): Record<string, Partial<Record<keyof typeof PATTERNS, number>>> {
  const found: Record<string, Partial<Record<keyof typeof PATTERNS, number>>> = {};
  for (const file of SCANNED.flatMap((directory) => sourceFiles(path.join(mobileRoot, directory)))) {
    const text = fs.readFileSync(file, "utf8");
    const counts: Partial<Record<keyof typeof PATTERNS, number>> = {};
    for (const [name, pattern] of Object.entries(PATTERNS)) {
      const count = text.match(pattern)?.length ?? 0;
      if (count) counts[name as keyof typeof PATTERNS] = count;
    }
    if (Object.keys(counts).length) found[path.relative(mobileRoot, file).split(path.sep).join("/")] = counts;
  }
  return found;
}

describe("S-46: no raw network call or cleartext URL outside the reviewed modules", () => {
  it("every fetch, WebSocket, XMLHttpRequest, EventSource, http:// and ws:// in the app is one reviewed for cleartext", () => {
    expect(networkUses()).toEqual(VETTED);
  });

  it("each cleartext URL in a vetted file is the one reviewed", () => {
    const found: Record<string, string[]> = {};
    for (const file of SCANNED.flatMap((directory) => sourceFiles(path.join(mobileRoot, directory)))) {
      const urls = fs.readFileSync(file, "utf8").match(CLEARTEXT_URL);
      if (urls) found[path.relative(mobileRoot, file).split(path.sep).join("/")] = urls;
    }
    expect(found).toEqual(CLEARTEXT_URLS);
  });

  it("a WebSocket constructor passed as a default is caught, and a type is not", () => {
    for (const use of ["new WebSocket(url)", "options.ctor ?? WebSocket", "const Ctor = WebSocket;"]) {
      expect(use.match(PATTERNS.webSocket)?.length, use).toBe(1);
    }
    for (const type of ["ctor?: typeof WebSocket", "socket: WebSocket | null = null", "(url: string) => WebSocket"]) {
      expect(type.match(PATTERNS.webSocket), type).toBeNull();
    }
  });

  it("a fetch through an object is caught", () => {
    for (const call of ["globalThis.fetch(url)", "window.fetch (url)", "self[\"fetch\"](url)", "api?.fetch(url)"]) {
      expect(call.match(PATTERNS.memberFetch)?.length, call).toBe(1);
    }
  });
});
