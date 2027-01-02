import LinkifyIt from "linkify-it";
import { describe, expect, it, vi } from "vitest";
import { hasTextLink, isExternalChatUrl, textLinks } from "./textLinks";

describe("chat text links", () => {
  it("preserves text and URL punctuation, ports, queries, fragments, and parentheses", () => {
    const text = "See (https://example.com/a_(b)), http://localhost:4173/path?q=a%20b#L2.\nThen www.example.com.";
    const parts = textLinks(text);
    expect(parts.map((part) => part.text).join("")).toBe(text);
    expect(parts.filter((part) => part.href).map((part) => part.href)).toEqual(["https://example.com/a_(b)", "http://localhost:4173/path?q=a%20b#L2", "http://www.example.com"]);
  });
  it("leaves file names whose extension is also a country-code domain as text", () => {
    const text = "Edit mcp.rs and AGENTS.md, then voice-onboarding-plan.md and backend/src/voice/elevenlabs.rs; see example.com/path too.";
    const parts = textLinks(text);
    expect(parts.map((part) => part.text).join("")).toBe(text);
    expect(parts.filter((part) => part.href)).toEqual([]);
  });
  it("still links schemed URLs, www addresses and bare email next to file names", () => {
    const parts = textLinks("mcp.rs at https://mcp.example/docs, www.example.com, or me@example.com");
    expect(parts.filter((part) => part.href).map((part) => part.href)).toEqual(["https://mcp.example/docs", "http://www.example.com", "mailto:me@example.com"]);
  });
  it("recognises email, telephone, and file URLs but leaves executable schemes inert", () => {
    const parts = textLinks("Contact me@example.com or tel:+15551234567. Read file:///tmp/report.md#L12. javascript:alert(1) data:text/html,hello");
    expect(parts.filter((part) => part.href).map((part) => part.href)).toEqual(["mailto:me@example.com", "tel:+15551234567", "file:///tmp/report.md#L12"]);
    expect(isExternalChatUrl("https://example.com")).toBe(true);
    expect(isExternalChatUrl("file:///tmp/report.md")).toBe(false);
    expect(isExternalChatUrl("javascript:alert(1)")).toBe(false);
  });

  it("matches textLinks link detection across all supported link kinds and link-free code", () => {
    // Join dotted host fixtures so CodeQL does not mistake LinkifyIt#match(text) for String#match(regexp).
    const dotted = (...parts: string[]) => parts.join(".");
    const positive = [
      "https://example.com/docs",
      "HTTP://LOCALHOST:3000/api",
      dotted("www", "example", "com/path"),
      dotted("WWW", "EXAMPLE", "ORG"),
      "mailto:team@example.com",
      "Contact dev@example.com for access",
      "tel:+15551234567",
      "file:///tmp/report.md#L12",
      "FILE:///workspace/src/index.ts",
    ];
    for (const sample of positive) {
      expect(hasTextLink(sample)).toBe(true);
      expect(textLinks(sample).some((part) => Boolean(part.href))).toBe(true);
    }

    const negative = [
      "",
      "export function sum(a: number, b: number) { return a + b; }",
      "// ordinary comment with //example.com and mcp.rs",
      "import { foo } from '@scope/pkg';\n@Component()\nclass App {}",
      `ftp://${dotted("files", "example", "com/archive", "tar", "gz")}`,
      "javascript:alert(1) data:text/html,hello",
      "localhost:3000 example.com/path",
    ];
    for (const sample of negative) {
      expect(hasTextLink(sample)).toBe(false);
      expect(textLinks(sample).some((part) => Boolean(part.href))).toBe(false);
    }
  });

  it("skips LinkifyIt.match completely when link-free code has no ASCII link triggers", () => {
    const matchSpy = vi.spyOn(LinkifyIt.prototype, "match");
    const linkFreeCode = "export function add(a: number, b: number) {\n  return a + b;\n}\n".repeat(100);
    expect(hasTextLink(linkFreeCode)).toBe(false);
    expect(textLinks(linkFreeCode)).toEqual([{ text: linkFreeCode }]);
    expect(matchSpy).not.toHaveBeenCalled();

    expect(hasTextLink(`${linkFreeCode}\n// https://example.com\n`)).toBe(true);
    expect(matchSpy).toHaveBeenCalledTimes(1);
    matchSpy.mockRestore();
  });
});
