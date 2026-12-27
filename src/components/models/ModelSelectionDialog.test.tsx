import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@/lib/api";
import type { HarnessInfo } from "@/types/session";

const mocks = vi.hoisted(() => ({
  models: [] as ModelInfo[],
  harnesses: [] as HarnessInfo[],
  refreshModels: vi.fn(async () => {}),
}));

vi.mock("@/lib/models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/models")>();
  return {
    ...actual,
    useModels: (harness?: string) =>
      harness ? mocks.models.filter((m) => m.harness === harness) : mocks.models,
    refreshModels: mocks.refreshModels,
  };
});

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ harnesses: mocks.harnesses }),
}));

vi.mock("@/lib/noticeDeferral", () => ({
  useNoticeDeferral: () => {},
}));

import { ModelSelectionDialog, type ModelSelectionValue } from "./ModelSelectionDialog";

function makeModel(overrides: Partial<ModelInfo> & Pick<ModelInfo, "id" | "label" | "harness">): ModelInfo {
  return {
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    acceptsImages: true,
    isDefault: false,
    upgrade: null,
    description: null,
    ...overrides,
  };
}

function makeHarness(id: string, name: string, available = true): HarnessInfo {
  return {
    id,
    name,
    binary: id,
    available,
    installHint: "",
    installUrl: "",
    caps: {
      images: true,
      steer: true,
      permissionModes: true,
      effort: true,
      slashCommands: true,
      atMentions: true,
      fork: true,
      resume: true,
    },
  };
}

beforeEach(() => {
  mocks.refreshModels.mockReset().mockResolvedValue(undefined);
  mocks.harnesses = [
    makeHarness("claude", "Claude Code", true),
    makeHarness("codex", "Codex", true),
    makeHarness("antigravity", "Antigravity", false),
  ];
  mocks.models = [
    makeModel({
      id: "claude-sonnet-4-6",
      label: "Sonnet 4.6",
      harness: "claude",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      isDefault: true,
      description: "Balanced reasoning",
    }),
    makeModel({
      id: "claude-haiku-4-5",
      label: "Haiku 4.5",
      harness: "claude",
      efforts: [],
      defaultEffort: null,
    }),
    makeModel({
      id: "gpt-5.4",
      label: "GPT-5.4",
      harness: "codex",
      efforts: ["low", "medium", "high"],
      isDefault: true,
    }),
    makeModel({
      id: "gpt-5.4-mini",
      label: "GPT-5.4 Mini",
      harness: "codex",
      efforts: ["low", "medium"],
    }),
  ];
});

afterEach(cleanup);

describe("ModelSelectionDialog", () => {
  it("renders placeholder when unset and selects provider, model, and reasoning effort", () => {
    const onChange = vi.fn();
    render(
      <ModelSelectionDialog
        value={{ agent: null, model: null, effort: null }}
        onChange={onChange}
        label="Coordinator model"
        placeholder="Inherit active tab"
        testId="coord-picker"
      />,
    );

    const trigger = screen.getByTestId("coord-picker");
    expect(trigger.textContent).toContain("Inherit active tab");
    expect(screen.queryByTestId("coord-picker-clear")).toBeNull();

    fireEvent.click(trigger);
    expect(mocks.refreshModels).toHaveBeenCalledTimes(1);

    const dialog = screen.getByTestId("coord-picker-dialog");
    expect(within(dialog).getByTestId("coord-picker-provider-claude").textContent).toContain("Claude Code");
    expect(within(dialog).getByTestId("coord-picker-provider-codex").textContent).toContain("Codex");
    expect(within(dialog).getByTestId("coord-picker-provider-antigravity").textContent).toContain("Not installed");

    // Switch provider to Codex, pick GPT-5.4, pick High effort, and Apply.
    fireEvent.click(within(dialog).getByTestId("coord-picker-provider-codex"));
    fireEvent.click(within(dialog).getByTestId("coord-picker-model-gpt-5.4"));
    // Efforts filtered strictly to GPT-5.4's supported list (Default, Low, Medium, High — no xhigh/max)
    expect(within(dialog).getByTestId("coord-picker-effort-high")).toBeTruthy();
    expect(within(dialog).queryByTestId("coord-picker-effort-xhigh")).toBeNull();

    fireEvent.click(within(dialog).getByTestId("coord-picker-effort-high"));
    fireEvent.click(within(dialog).getByTestId("coord-picker-apply"));

    expect(onChange).toHaveBeenCalledWith({
      agent: "codex",
      model: "gpt-5.4",
      effort: "high",
    });
  });

  it("displays AgentMark, Provider · Model · Effort on trigger and supports quick clear/inherit", () => {
    const onChange = vi.fn();
    const value: ModelSelectionValue = {
      agent: "claude",
      model: "claude-sonnet-4-6",
      effort: "xhigh",
    };

    render(
      <ModelSelectionDialog
        value={value}
        onChange={onChange}
        label="Other agents’ model"
        inheritLabel="Same as the main agent"
        testId="worker-picker"
      />,
    );

    const trigger = screen.getByTestId("worker-picker");
    expect(trigger.textContent).toContain("Claude Code · Sonnet 4.6 · Extra high");
    expect(trigger.querySelector('[data-agent-id="claude"]')).toBeTruthy();

    fireEvent.click(screen.getByTestId("worker-picker-clear"));
    expect(onChange).toHaveBeenCalledWith({ agent: null, model: null, effort: null });
  });

  it("filters catalog models via search and resets unsupported effort when choosing a zero-effort model", () => {
    const onChange = vi.fn();
    render(
      <ModelSelectionDialog
        value={{ agent: "claude", model: "claude-sonnet-4-6", effort: "max" }}
        onChange={onChange}
        label="Coordinator model"
        testId="search-picker"
      />,
    );

    fireEvent.click(screen.getByTestId("search-picker"));
    const dialog = screen.getByTestId("search-picker-dialog");

    fireEvent.change(within(dialog).getByTestId("search-picker-search"), {
      target: { value: "haiku" },
    });
    expect(within(dialog).queryByTestId("search-picker-model-claude-sonnet-4-6")).toBeNull();
    fireEvent.click(within(dialog).getByTestId("search-picker-model-claude-haiku-4-5"));
    expect(within(dialog).queryByTestId("search-picker-effort-max")).toBeNull();

    fireEvent.click(within(dialog).getByTestId("search-picker-apply"));
    expect(onChange).toHaveBeenCalledWith({
      agent: "claude",
      model: "claude-haiku-4-5",
      effort: null,
    });
  });

  it("supports custom model ID fallback with full effort choices", () => {
    const onChange = vi.fn();
    render(
      <ModelSelectionDialog
        value={{ agent: null, model: null, effort: null }}
        onChange={onChange}
        label="Other agents’ model"
        allowCustomModel
        testId="custom-picker"
      />,
    );

    fireEvent.click(screen.getByTestId("custom-picker"));
    const dialog = screen.getByTestId("custom-picker-dialog");

    fireEvent.change(within(dialog).getByTestId("custom-picker-custom-input"), {
      target: { value: "preview-reasoning-v9" },
    });
    fireEvent.click(within(dialog).getByTestId("custom-picker-effort-max"));
    fireEvent.click(within(dialog).getByTestId("custom-picker-apply"));

    expect(onChange).toHaveBeenCalledWith({
      agent: "claude",
      model: "preview-reasoning-v9",
      effort: "max",
    });
  });

  it("hides custom model input and inherit controls when allowCustomModel/allowInherit are false", () => {
    const onChange = vi.fn();
    render(
      <ModelSelectionDialog
        value={{ agent: "codex", model: "gpt-5.4", effort: null }}
        onChange={onChange}
        label="Strict picker"
        allowInherit={false}
        allowCustomModel={false}
        testId="strict-picker"
      />,
    );

    expect(screen.queryByTestId("strict-picker-clear")).toBeNull();
    fireEvent.click(screen.getByTestId("strict-picker"));
    const dialog = screen.getByTestId("strict-picker-dialog");
    expect(within(dialog).queryByTestId("strict-picker-custom-input")).toBeNull();
    expect(within(dialog).queryByTestId("strict-picker-inherit")).toBeNull();
  });
});
