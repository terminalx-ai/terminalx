import { describe, expect, it } from "vitest";
import {
  formatShareIntentPrompt,
  isShareIntentUrl,
  MAX_SHARE_FILE_BYTES,
  MAX_SHARE_FILES,
  MAX_SHARE_TEXT_BYTES,
  MAX_SHARE_URLS,
  parseShareIntentUrl,
} from "./parse-share-intent";

describe("PRO-643: terminalx://share deep-link parser & sanitizer", () => {
  it("parses valid text, title, web URLs, and safe image/file refs", () => {
    const url =
      "terminalx://share?title=Bug+Report&text=Check+this+trace&url=https%3A%2F%2Fgithub.com%2Forg%2Frepo%2Fissues%2F42" +
      "&image=file%3A%2F%2F%2Fvar%2Fmobile%2FContainers%2FShared%2Fshot.png" +
      "&file=content%3A%2F%2Fcom.terminalx.share%2Flogs%2Fcrash.txt&target=new";

    expect(isShareIntentUrl(url)).toBe(true);
    const parsed = parseShareIntentUrl(url);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.intent).toMatchObject({
      title: "Bug Report",
      text: "Check this trace",
      textTruncated: false,
      urls: ["https://github.com/org/repo/issues/42"],
      target: "new",
      droppedCount: 0,
    });
    expect(parsed.intent.attachments).toEqual([
      {
        kind: "image",
        uri: "file:///var/mobile/Containers/Shared/shot.png",
        name: "shot.png",
        mediaType: null,
        sizeBytes: null,
      },
      {
        kind: "file",
        uri: "content://com.terminalx.share/logs/crash.txt",
        name: "crash.txt",
        mediaType: null,
        sizeBytes: null,
      },
    ]);
    expect(formatShareIntentPrompt(parsed.intent)).toBe(
      "Bug Report\n\nCheck this trace\n\nhttps://github.com/org/repo/issues/42",
    );
  });

  it("rejects non-terminalx schemes, non-share paths, and empty payloads", () => {
    expect(isShareIntentUrl("https://terminalx.ai/share?text=hi")).toBe(false);
    expect(parseShareIntentUrl("javascript:alert(1)")).toMatchObject({ ok: false, code: "unsupported_scheme" });
    expect(parseShareIntentUrl("terminalx://session/s1")).toMatchObject({ ok: false, code: "not_share_intent" });
    expect(parseShareIntentUrl("terminalx://share?target=new")).toMatchObject({ ok: false, code: "empty_payload" });
  });

  it("drops unsafe URL schemes, path-traversal file refs, and oversized attachments", () => {
    const attachmentsJson = encodeURIComponent(
      JSON.stringify([
        { uri: "file:///shared/../../etc/passwd", name: "passwd", sizeBytes: 100 },
        { uri: "file:///shared/too-big.png", name: "too-big.png", sizeBytes: MAX_SHARE_FILE_BYTES + 1 },
        { uri: "javascript:alert(1)", name: "xss.png" },
        { uri: "file:///shared/ok.jpg", name: "ok.jpg", mediaType: "image/jpeg", sizeBytes: 4096 },
      ]),
    );
    const url =
      `terminalx://share?url=javascript%3Aalert(1)&url=file%3A%2F%2F%2Fetc%2Fhosts&url=https%3A%2F%2Fdocs.example.com%2Fa&images=${attachmentsJson}&sessionId=sess-99`;

    const parsed = parseShareIntentUrl(url);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.intent.urls).toEqual(["https://docs.example.com/a"]);
    expect(parsed.intent.attachments).toEqual([
      {
        kind: "image",
        uri: "file:///shared/ok.jpg",
        name: "ok.jpg",
        mediaType: "image/jpeg",
        sizeBytes: 4096,
      },
    ]);
    expect(parsed.intent.droppedCount).toBe(5);
    expect(parsed.intent.target).toBe("session");
    expect(parsed.intent.sessionId).toBe("sess-99");
  });

  it("caps text bytes, URL count, and attachment count", () => {
    const longText = "a".repeat(MAX_SHARE_TEXT_BYTES + 500);
    const parsedLong = parseShareIntentUrl(`terminalx://share?text=${longText}`);
    expect(parsedLong.ok).toBe(true);
    if (parsedLong.ok) {
      expect(parsedLong.intent.textTruncated).toBe(true);
      expect(new TextEncoder().encode(parsedLong.intent.text!).length).toBeLessThanOrEqual(MAX_SHARE_TEXT_BYTES);
    }

    const manyUrls = Array.from({ length: MAX_SHARE_URLS + 4 }, (_, i) => `url=${encodeURIComponent(`https://example.com/${i}`)}`).join("&");
    const manyFiles = Array.from({ length: MAX_SHARE_FILES + 3 }, (_, i) => `file=${encodeURIComponent(`file:///tmp/f${i}.txt`)}`).join("&");
    const parsedMany = parseShareIntentUrl(`terminalx://share?${manyUrls}&${manyFiles}`);
    expect(parsedMany.ok).toBe(true);
    if (parsedMany.ok) {
      expect(parsedMany.intent.urls).toHaveLength(MAX_SHARE_URLS);
      expect(parsedMany.intent.attachments).toHaveLength(MAX_SHARE_FILES);
      expect(parsedMany.intent.droppedCount).toBe(7);
    }
  });
});
