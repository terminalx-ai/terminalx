import { useRef } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ALL_PLUGIN_COMMAND_NAMES } from "@/lib/pluginCatalog";
import { useCommandChip } from "./CommandChip";
import type { SlashIconSource } from "./slashCommands";

function Harness({ draft, source }: { draft: string; source: SlashIconSource }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const known = new Set([...ALL_PLUGIN_COMMAND_NAMES, "review"]);
  const chip = useCommandChip({
    field: ref,
    draft,
    known,
    sourceOf: () => source,
    onDraftChange: () => {},
  });
  return (
    <div className="relative">
      {chip.overlay}
      <textarea ref={ref} value={draft} readOnly style={chip.textStyle} />
    </div>
  );
}

afterEach(cleanup);

it("renders official plugin brand logo + command name for plugin slash commands", () => {
  const cases = [
    { draft: "/gdocs Summarize this design doc and list the open questions", cmd: "gdocs", logo: "google-docs" },
    { draft: "/figma Implement this Figma frame", cmd: "figma", logo: "figma" },
    { draft: "/canva-brand-check Check against my brand kit", cmd: "canva-brand-check", logo: "canva" },
    { draft: "/gemini-api Build a stateful multi-turn chat script", cmd: "gemini-api", logo: "gemini-api" },
    { draft: "/kling-ai Show my Kling AI models and credit balance.", cmd: "kling-ai", logo: "kling-ai" },
    { draft: "/chemistry Show me the two-step mechanism for the synthesis of aspirin", cmd: "chemistry", logo: "chemistry" },
  ];

  for (const testCase of cases) {
    const { container, unmount } = render(<Harness draft={testCase.draft} source="plugin" />);
    const chip = screen.getByTestId("composer-command-chip");
    expect(chip.getAttribute("data-command-chip")).toBe(testCase.cmd);
    expect(chip.getAttribute("data-plugin-chip")).toBe(testCase.logo);
    expect(container.querySelector(`[data-plugin-logo="${testCase.logo}"]`)).toBeTruthy();
    unmount();
  }
});

it("keeps standard chip styling without a plugin logo for non-plugin builtin commands", () => {
  const { container } = render(<Harness draft="/review fix the bug" source="builtin" />);
  const chip = screen.getByTestId("composer-command-chip");
  expect(chip.getAttribute("data-command-chip")).toBe("review");
  expect(chip.getAttribute("data-plugin-chip")).toBeNull();
  expect(container.querySelector("[data-plugin-logo]")).toBeNull();
});
