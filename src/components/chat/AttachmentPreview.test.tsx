// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentPreview, textSnippet } from "./AttachmentPreview";

afterEach(() => {
  cleanup();
});

describe("AttachmentPreview textSnippet", () => {
  it("skips leading code-fence-only lines and strips raw markdown markers", () => {
    const markdown = [
      "```markdown",
      "# Heading title",
      "You are working on **TerminalX** with `vitest` and __clean__ text",
      "> Quoted line",
      "```",
    ].join("\n");
    expect(textSnippet(markdown)).toBe("Heading title\nYou are working on TerminalX with vitest and clean text\nQuoted line");
  });

  it("skips tilde fences and indented fences", () => {
    const content = "  ~~~ts\nconst x = 1;\n~~~\nconst y = 2;\n";
    expect(textSnippet(content)).toBe("const x = 1;\nconst y = 2;");
  });

  it("returns null when content contains only blank lines and code fences", () => {
    expect(textSnippet("```markdown\n\n```\n~~~\n")).toBeNull();
  });

  it("renders preview text lines with truncation or wrapping instead of raw sideways clipping", () => {
    const longLine = "You are working on **TerminalX** with a very long line that should never clip mid-word without ellipsis";
    render(<AttachmentPreview name="pasted-text.txt" size={11_264} text={`${longLine}\nSecond line`} />);
    const preview = screen.getByTestId("attachment-text");
    const cls = preview.className;
    const wraps = cls.includes("whitespace-pre-wrap") && cls.includes("line-clamp-3");
    const perLineTruncate = [...preview.querySelectorAll("*")].some((el) => el.className.includes("truncate"));
    expect(wraps || perLineTruncate).toBe(true);
  });
});
