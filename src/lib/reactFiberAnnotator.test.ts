import { describe, expect, it, vi } from "vitest";
import {
  buildCdpInspectorScript,
  buildElementSelector,
  createVisualAnnotation,
  extractFiberSourceFromElement,
  formatElementAnnotationForPrompt,
  formatTargetHeading,
  removeVisualAnnotation,
  updateVisualAnnotationNote,
} from "./reactFiberAnnotator";

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  });
}

describe("reactFiberAnnotator (PRO-615)", () => {
  it("extracts component name, _debugSource, owner stack, selector, ARIA metadata, and rect from __reactFiber$", () => {
    document.body.innerHTML = `<main><section class="card"><button data-testid="save-btn" aria-label="Save settings">Save</button></section></main>`;
    const button = document.querySelector("button")!;
    mockRect(button, { left: 120.4, top: 88.6, width: 96.2, height: 32.1 });

    function App() {}
    function SettingsForm() {}
    const SaveButton = { displayName: "SaveButton" };

    const appFiber = {
      type: App,
      _debugSource: { fileName: "/Users/dev/repo/src/App.tsx", lineNumber: 12, columnNumber: 4 },
      _debugOwner: null,
      return: null,
    };
    const formFiber = {
      type: SettingsForm,
      _debugSource: { fileName: "/Users/dev/repo/src/components/SettingsForm.tsx", lineNumber: 28, columnNumber: 6 },
      _debugOwner: appFiber,
      return: appFiber,
    };
    const saveButtonFiber = {
      type: SaveButton,
      _debugSource: { fileName: "/Users/dev/repo/src/components/SaveButton.tsx", lineNumber: 42, columnNumber: 10 },
      _debugOwner: formFiber,
      return: formFiber,
    };
    const hostFiber = {
      type: "button",
      _debugSource: { fileName: "/Users/dev/repo/src/components/SaveButton.tsx", lineNumber: 42, columnNumber: 10 },
      _debugOwner: saveButtonFiber,
      return: saveButtonFiber,
    };

    (button as unknown as Record<string, unknown>).__reactFiber$abc123 = hostFiber;

    const target = extractFiberSourceFromElement(button, { stripPathPrefix: "/Users/dev/repo" });
    expect(target).not.toBeNull();
    expect(target!.componentName).toBe("SaveButton");
    expect(target!.source).toEqual({
      fileName: "src/components/SaveButton.tsx",
      lineNumber: 42,
      columnNumber: 10,
    });
    expect(target!.ownerStack.map((f) => f.name)).toEqual(["SaveButton", "SettingsForm", "App"]);
    expect(target!.selector).toBe('[data-testid="save-btn"]');
    expect(target!.ariaRole).toBe("button");
    expect(target!.ariaName).toBe("Save settings");
    expect(target!.rect).toEqual({ x: 120, y: 89, width: 96, height: 32 });
    expect(formatTargetHeading(target!)).toBe("SaveButton (src/components/SaveButton.tsx:42)");
  });

  it("supports legacy __reactInternalInstance$ and forwardRef/memo component wrappers", () => {
    document.body.innerHTML = `<div id="hero-banner"><span>Hello</span></div>`;
    const span = document.querySelector("span")!;
    mockRect(span, { left: 10, top: 20, width: 200, height: 40 });

    const memoType = { type: { displayName: "HeroHeading" } };
    const memoFiber = {
      type: memoType,
      _debugSource: { fileName: "src\\components\\Hero.tsx", lineNumber: 19 },
      return: null,
    };
    const hostFiber = {
      type: "span",
      return: memoFiber,
    };
    (span as unknown as Record<string, unknown>).__reactInternalInstance$legacy = hostFiber;

    const target = extractFiberSourceFromElement(span);
    expect(target!.componentName).toBe("HeroHeading");
    expect(target!.source).toEqual({ fileName: "src/components/Hero.tsx", lineNumber: 19 });
    expect(buildElementSelector(span)).toBe("#hero-banner > span");
  });

  it("handles plain non-React DOM elements cleanly without throwing", () => {
    document.body.innerHTML = `<nav aria-label="Primary"><a href="/docs">Docs</a></nav>`;
    const link = document.querySelector("a")!;
    mockRect(link, { left: 4, top: 8, width: 60, height: 24 });

    const target = extractFiberSourceFromElement(link);
    expect(target).not.toBeNull();
    expect(target!.componentName).toBeNull();
    expect(target!.source).toBeNull();
    expect(target!.ownerStack).toEqual([]);
    expect(target!.ariaRole).toBe("link");
    expect(target!.ariaName).toBe("Docs");
    expect(formatTargetHeading(target!)).toBe("nav > a");
  });

  it("generates an executable CDP inspector script that recovers fiber metadata", () => {
    document.body.innerHTML = `<div><button id="deploy-btn">Deploy</button></div>`;
    const btn = document.getElementById("deploy-btn")!;
    mockRect(btn, { left: 50, top: 60, width: 110, height: 36 });

    function DeployCard() {}
    const ownerFiber = {
      type: DeployCard,
      _debugSource: { fileName: "/repo/src/DeployCard.tsx", lineNumber: 77, columnNumber: 2 },
      return: null,
    };
    (btn as unknown as Record<string, unknown>).__reactFiber$xyz = {
      type: "button",
      _debugSource: { fileName: "/repo/src/DeployCard.tsx", lineNumber: 77, columnNumber: 2 },
      _debugOwner: ownerFiber,
      return: ownerFiber,
    };

    const script = buildCdpInspectorScript({
      selector: "#deploy-btn",
      stripPathPrefix: "/repo",
    });

    // Execute the generated CDP expression against the live jsdom document.
    const result = new Function(`return ${script}`)();
    expect(result).toMatchObject({
      componentName: "DeployCard",
      source: { fileName: "src/DeployCard.tsx", lineNumber: 77, columnNumber: 2 },
      selector: "#deploy-btn",
      ariaRole: "button",
      ariaName: "Deploy",
      rect: { x: 50, y: 60, width: 110, height: 36 },
    });
  });

  it("formats single and multiple annotations with exact ComponentName (file:line) + note blocks", () => {
    const target1 = {
      componentName: "HeaderNav",
      source: { fileName: "src/components/HeaderNav.tsx", lineNumber: 42, columnNumber: 8 },
      ownerStack: [
        { name: "HeaderNav", source: null },
        { name: "AppShell", source: null },
      ],
      selector: "header > nav",
      tagName: "nav",
      ariaRole: "navigation",
      ariaName: "Top navigation",
      textPreview: "Dashboard Settings",
      rect: { x: 0, y: 0, width: 1280, height: 56 },
    };
    const target2 = {
      componentName: "PrimaryButton",
      source: { fileName: "src/components/ui/Button.tsx", lineNumber: 15 },
      ownerStack: [{ name: "PrimaryButton", source: null }],
      selector: '[data-testid="submit"]',
      tagName: "button",
      ariaRole: "button",
      ariaName: "Submit",
      textPreview: "Submit",
      rect: { x: 20, y: 100, width: 80, height: 32 },
    };

    let list = createVisualAnnotation([], target1, "Reduce top padding to 8px");
    const singlePrompt = formatElementAnnotationForPrompt(list[0], { pageUrl: "http://localhost:5173" });
    expect(singlePrompt).toContain("Visual annotations for http://localhost:5173:");
    expect(singlePrompt).toContain("HeaderNav (src/components/HeaderNav.tsx:42)");
    expect(singlePrompt).toContain("owners: AppShell > HeaderNav");
    expect(singlePrompt).toContain("Note: Reduce top padding to 8px");

    list = createVisualAnnotation(list, target2, "Use accent variant");
    list = updateVisualAnnotationNote(list, list[1].id, "Use primary solid variant");
    const multiPrompt = formatElementAnnotationForPrompt(list);
    expect(multiPrompt).toContain("1. HeaderNav (src/components/HeaderNav.tsx:42)");
    expect(multiPrompt).toContain("2. PrimaryButton (src/components/ui/Button.tsx:15)");
    expect(multiPrompt).toContain("Note: Use primary solid variant");

    const remaining = removeVisualAnnotation(list, list[0].id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].index).toBe(1);
  });
});
