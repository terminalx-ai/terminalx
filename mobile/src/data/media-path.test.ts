import { describe, expect, it } from "vitest";
import {
  attachmentLinkPath,
  documentLinkPath,
  extractMentionedMedia,
  isChatMediaToken,
  isSessionMediaPath,
  mediaLinkPath,
} from "./media-path";

describe("media-path Windows, document, and chat-media token parsing", () => {
  it("accepts valid Unix, relative, Windows drive, and backslash paths", () => {
    expect(isSessionMediaPath("out/shot.png")).toBe(true);
    expect(isSessionMediaPath("out\\shot.png")).toBe(true);
    expect(isSessionMediaPath("C:\\Users\\dev\\video.mp4")).toBe(true);
    expect(isSessionMediaPath("C:/Users/dev/video.mp4")).toBe(true);
    expect(isSessionMediaPath("/Users/dev/clip.mov")).toBe(true);

    expect(mediaLinkPath("C:\\Users\\dev\\video.mp4")).toBe("C:/Users/dev/video.mp4");
    expect(mediaLinkPath("file:///C:/Users/dev/My%20Video.mp4")).toBe("C:/Users/dev/My Video.mp4");
    expect(mediaLinkPath("file://localhost/C:/Users/dev/shot.png#top")).toBe("C:/Users/dev/shot.png");
    expect(mediaLinkPath("out\\shot.png")).toBe("out/shot.png");
    expect(mediaLinkPath("./out/chart.png?v=1")).toBe("out/chart.png");
  });

  it("rejects traversal, UNC shares, null bytes, drive-relative paths, and URL schemes", () => {
    for (const bad of [
      "",
      "../secret.png",
      "out\\..\\secret.png",
      "C:\\Users\\..\\secret.png",
      "file:///work/%2e%2e/clip.mp4",
      "//server/share/a.png",
      "\\\\server\\share\\a.png",
      "a\0b.png",
      "C:relative.png",
      "C:/dir/bad:name.png",
      "file://another-mac/x.png",
      "./%2Fother/a.png",
      "./%5Cother/a.png",
      "bad%xx.png",
      "data:image/png,x.png",
      "javascript:foo.mp4",
      "vbscript:foo.mp4",
      "https://example.com/demo.mp4",
      "http://localhost:3000/shot.png",
      "screenshots/recheck-*.png",
      "/Users/dev/screenshots/*.png",
      ".mp4",
      "out/.png",
    ]) {
      expect(mediaLinkPath(bad), `mediaLinkPath(${bad})`).toBeNull();
      expect(attachmentLinkPath(bad), `attachmentLinkPath(${bad})`).toBeNull();
    }
    expect(isSessionMediaPath("C:\\Users\\..\\secret.png")).toBe(false);
    expect(isSessionMediaPath("\\\\server\\share\\a.png")).toBe(false);
    expect(isSessionMediaPath("//host/a.png")).toBe(false);
    expect(isSessionMediaPath("a\0b.png")).toBe(false);
    expect(isSessionMediaPath("javascript:foo.mp4")).toBe(false);
  });

  it("accepts opaque chat-media tokens across session, media, and document helpers", () => {
    const token = "chat-media:tab-1:42:0";
    expect(isChatMediaToken(token)).toBe(true);
    expect(isSessionMediaPath(token)).toBe(true);
    expect(mediaLinkPath(token)).toBe(token);
    expect(documentLinkPath(token)).toBe(token);
    expect(attachmentLinkPath(token)).toEqual({ path: token, kind: "document" });

    expect(isChatMediaToken("chat-media:../bad:1:0")).toBe(false);
    expect(isChatMediaToken("chat-media:tab:abc:0")).toBe(false);
  });

  it("recognizes document extensions separately from media extensions", () => {
    for (const ext of ["pdf", "md", "markdown", "html", "htm", "txt", "csv", "json", "svg", "docx", "pptx", "xlsx", "rtf"]) {
      const file = `docs/sample.${ext}`;
      expect(mediaLinkPath(file), `mediaLinkPath(${file})`).toBeNull();
      expect(documentLinkPath(file), `documentLinkPath(${file})`).toBe(file);
      expect(attachmentLinkPath(file), `attachmentLinkPath(${file})`).toEqual({ path: file, kind: "document" });
    }
    expect(attachmentLinkPath("clips/demo.mp4")).toEqual({ path: "clips/demo.mp4", kind: "video" });
    expect(attachmentLinkPath("shots/home.png")).toEqual({ path: "shots/home.png", kind: "image" });
  });

  it("extracts mentioned media and documents in order, deduplicated up to 8, ignoring web URLs and code fences", () => {
    const text = [
      "Ignore https://example.com/remote.mp4 and //server/share/unc.png and \\\\win\\share\\unc2.png.",
      "```ts",
      'const ignored = "fenced/shot.png";',
      "```",
      "First [E2E video](file:///Users/dev/june-google-e2e-simulator.mp4) and ![Shot](out\\shot.png).",
      "Windows file C:\\Users\\dev\\clip.mov, inline `docs/report.pdf`, duplicate june-google-e2e-simulator.mp4,",
      "and opaque chat-media:t1:9:0 plus :codex-file-citation{path=\"/abs/summary.xlsx\" purpose=\"output\"}.",
    ].join("\n");

    expect(extractMentionedMedia(text)).toEqual([
      { path: "/Users/dev/june-google-e2e-simulator.mp4", kind: "video" },
      { path: "out/shot.png", kind: "image" },
      { path: "C:/Users/dev/clip.mov", kind: "video" },
      { path: "docs/report.pdf", kind: "document" },
      { path: "june-google-e2e-simulator.mp4", kind: "video" },
      { path: "chat-media:t1:9:0", kind: "document" },
      { path: "/abs/summary.xlsx", kind: "document" },
    ]);

    const many = Array.from({ length: 12 }, (_, i) => `clip-${i}.mp4`).join(" ");
    expect(extractMentionedMedia(many)).toHaveLength(8);
  });
});

it.each(["mp3", "m4a", "aac", "wav", "ogg", "flac", "aiff", "caf", "usdz"])("recognizes safe bare, relative and Windows %s attachments without widening source or link rules", (ext) => {
  expect(extractMentionedMedia(`song.${ext} output/song.${ext} C:\\output\\song.${ext}`)).toEqual([
    { path: `song.${ext}`, kind: "document" },
    { path: `output/song.${ext}`, kind: "document" },
    { path: `C:/output/song.${ext}`, kind: "document" },
  ]);
  expect(extractMentionedMedia(`\`\`\`\noutput/song.${ext}\n\`\`\` https://example.test/song.${ext} ../song.${ext} //host/song.${ext} package.json README.md`)).toEqual([]);
});
