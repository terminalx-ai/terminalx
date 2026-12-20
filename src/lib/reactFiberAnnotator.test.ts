import { describe, expect, it, vi } from "vitest";
import {
  buildCdpInspectorScript,
  buildElementSelector,
  createVisualAnnotation,
  extractFiberSourceFromElement,
  formatElementAnnotationForPrompt,
  formatTargetHeading,
  normalizeElementAnnotationTarget,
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

  it("extracts React 19 _debugStack, ComponentInfo owners, and memo(forwardRef) while skipping anonymous/internal wrappers", () => {
    document.body.innerHTML = `<section><button id="buy-now">Buy now</button></section>`;
    const button = document.getElementById("buy-now")!;
    mockRect(button, { left: 16, top: 24, width: 120, height: 36 });

    const serverLayoutOwner = {
      name: "StorefrontLayout",
      debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at StorefrontLayout (http://localhost:5173/@fs/Users/dev/repo/src/app/StorefrontLayout.tsx:14:3)",
        ].join("\n"),
      },
      owner: null,
    };

    const productCardOwner = {
      name: "ProductCard",
      debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at jsxDEVImpl (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=abc:84:12)",
          "    at ProductCard (http://localhost:5173/src/components/ProductCard.tsx?t=1700000:58:9)",
        ].join("\n"),
      },
      owner: serverLayoutOwner,
    };

    function PurchaseButton() {}
    const memoForwardRefType = { type: { render: PurchaseButton } };
    const unnamedArrow = (() => () => null)();
    const anonWrapperFiber = {
      type: { displayName: "ForwardRef" },
      _debugOwner: productCardOwner,
      return: {
        type: unnamedArrow,
        return: {
          type: { displayName: "Fragment" },
          return: {
            type: memoForwardRefType,
            _debugOwner: productCardOwner,
            return: null,
          },
        },
      },
    };

    const hostFiber = {
      type: "button",
      _debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js:12:5)",
          "    at PurchaseButton (http://localhost:5173/@fs/Users/dev/repo/src/components/PurchaseButton.tsx:31:11)",
        ].join("\n"),
      },
      _debugOwner: {
        type: memoForwardRefType,
        _debugOwner: productCardOwner,
        return: anonWrapperFiber,
      },
      return: anonWrapperFiber,
    };

    (button as unknown as Record<string, unknown>).__reactFiber$r19 = hostFiber;

    const target = extractFiberSourceFromElement(button, { stripPathPrefix: "/Users/dev/repo" });
    expect(target).not.toBeNull();
    expect(target!.componentName).toBe("PurchaseButton");
    expect(target!.source).toEqual({
      fileName: "src/components/PurchaseButton.tsx",
      lineNumber: 31,
      columnNumber: 11,
    });
    expect(target!.ownerStack.map((f) => f.name)).toEqual([
      "PurchaseButton",
      "ProductCard",
      "StorefrontLayout",
    ]);
    expect(target!.ownerStack[1].source).toEqual({
      fileName: "src/components/ProductCard.tsx",
      lineNumber: 58,
      columnNumber: 9,
    });
    expect(target!.ownerStack[2].source).toEqual({
      fileName: "src/app/StorefrontLayout.tsx",
      lineNumber: 14,
      columnNumber: 3,
    });
  });

  it("resolves explicit/implicit ARIA roles and accessible names (aria-labelledby, label, alt, title, submit value)", () => {
    document.body.innerHTML = `
      <div>
        <span id="lbl-1">Billing</span>
        <span id="lbl-2">Email</span>
        <input id="email-input" type="text" aria-labelledby="lbl-1 lbl-2" />
        <label for="opt-in">Receive updates</label>
        <input id="opt-in" type="checkbox" />
        <img id="hero-img" src="/hero.png" alt="Product dashboard preview" />
        <div id="custom-tab" role="tab button" title="Settings tab"></div>
        <input id="go-btn" type="submit" value="Continue" />
        <a id="no-href-link">Placeholder anchor</a>
      </div>
    `;

    const email = document.getElementById("email-input")!;
    const checkbox = document.getElementById("opt-in")!;
    const img = document.getElementById("hero-img")!;
    const tab = document.getElementById("custom-tab")!;
    const submit = document.getElementById("go-btn")!;
    const noHref = document.getElementById("no-href-link")!;
    for (const el of [email, checkbox, img, tab, submit, noHref]) {
      mockRect(el, { left: 0, top: 0, width: 40, height: 20 });
    }

    expect(extractFiberSourceFromElement(email)).toMatchObject({
      ariaRole: "textbox",
      ariaName: "Billing Email",
    });
    expect(extractFiberSourceFromElement(checkbox)).toMatchObject({
      ariaRole: "checkbox",
      ariaName: "Receive updates",
    });
    expect(extractFiberSourceFromElement(img)).toMatchObject({
      ariaRole: "img",
      ariaName: "Product dashboard preview",
    });
    expect(extractFiberSourceFromElement(tab)).toMatchObject({
      ariaRole: "tab",
      ariaName: "Settings tab",
    });
    expect(extractFiberSourceFromElement(submit)).toMatchObject({
      ariaRole: "button",
      ariaName: "Continue",
    });
    expect(extractFiberSourceFromElement(noHref)).toMatchObject({
      ariaRole: null,
      ariaName: "Placeholder anchor",
    });
  });

  it("handles production-minified React fibers without _debugSource/_debugStack gracefully", () => {
    document.body.innerHTML = `<button class="cta">Upgrade</button>`;
    const btn = document.querySelector("button")!;
    mockRect(btn, { left: 10, top: 10, width: 90, height: 30 });

    function UpgradeBanner() {}
    const hostFiber = {
      type: "button",
      return: {
        type: UpgradeBanner,
        return: null,
      },
    };
    (btn as unknown as Record<string, unknown>).__reactFiber$prod = hostFiber;

    const target = extractFiberSourceFromElement(btn);
    expect(target).toMatchObject({
      componentName: "UpgradeBanner",
      source: null,
      ariaRole: "button",
      ariaName: "Upgrade",
    });
    expect(formatTargetHeading(target!)).toBe("UpgradeBanner (button.cta)");
  });

  it("executes CDP inspector script safely for React 19 fibers, plain HTML, and cross-origin/same-origin iframes", () => {
    // 1. React 19 _debugStack at (x, y)
    document.body.innerHTML = `<main><button id="r19-btn" aria-label="Publish draft">Publish</button></main>`;
    const btn = document.getElementById("r19-btn")!;
    mockRect(btn, { left: 40, top: 80, width: 100, height: 32 });
    function PublishBar() {}
    const owner = {
      type: PublishBar,
      _debugStack: {
        stack: "PublishBar@http://localhost:5173/src/components/PublishBar.tsx:91:6",
      },
      _debugOwner: null,
      return: null,
    };
    (btn as unknown as Record<string, unknown>).__reactFiber$r19cdp = {
      type: "button",
      _debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at jsxDEVImpl (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js:5:1)",
          "    at PublishBar (http://localhost:5173/src/components/PublishBar.tsx:91:6)",
        ].join("\n"),
      },
      _debugOwner: owner,
      return: owner,
    };

    const origElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: vi.fn(() => btn),
    });

    try {
      const r19Script = buildCdpInspectorScript({ x: 55, y: 90, stripPathPrefix: "/repo" });
      const r19Result = new Function(`return ${r19Script}`)();
      expect(r19Result).toMatchObject({
        componentName: "PublishBar",
        source: { fileName: "src/components/PublishBar.tsx", lineNumber: 91, columnNumber: 6 },
        ownerStack: [{ name: "PublishBar", source: { fileName: "src/components/PublishBar.tsx", lineNumber: 91, columnNumber: 6 } }],
        selector: "#r19-btn",
        tagName: "button",
        ariaRole: "button",
        ariaName: "Publish draft",
        rect: { x: 40, y: 80, width: 100, height: 32 },
      });

      // 2. Cross-origin iframe throwing SecurityError on contentDocument -> zero-throw fallback to <iframe>
      document.body.innerHTML = `<iframe id="xorigin-frame" title="Embedded payment form"></iframe>`;
      const iframe = document.getElementById("xorigin-frame")!;
      mockRect(iframe, { left: 10, top: 20, width: 300, height: 150 });
      Object.defineProperty(iframe, "contentDocument", {
        configurable: true,
        get() {
          throw new DOMException("Blocked a frame with origin", "SecurityError");
        },
      });
      (document.elementFromPoint as ReturnType<typeof vi.fn>).mockReturnValue(iframe);

      const xOriginScript = buildCdpInspectorScript({ x: 50, y: 60 });
      const xOriginResult = new Function(`return ${xOriginScript}`)();
      expect(xOriginResult).toMatchObject({
        componentName: null,
        source: null,
        ownerStack: [],
        selector: "#xorigin-frame",
        tagName: "iframe",
        ariaName: "Embedded payment form",
        rect: { x: 10, y: 20, width: 300, height: 150 },
      });

      // 3. Plain non-React HTML element
      document.body.innerHTML = `<article><h2 id="plain-title">Release Notes</h2></article>`;
      const heading = document.getElementById("plain-title")!;
      mockRect(heading, { left: 12, top: 18, width: 220, height: 28 });
      (document.elementFromPoint as ReturnType<typeof vi.fn>).mockReturnValue(heading);

      const plainScript = buildCdpInspectorScript({ x: 30, y: 25 });
      const plainResult = new Function(`return ${plainScript}`)();
      expect(plainResult).toMatchObject({
        componentName: null,
        source: null,
        ownerStack: [],
        selector: "#plain-title",
        tagName: "h2",
        ariaRole: "heading",
        ariaName: "Release Notes",
        rect: { x: 12, y: 18, width: 220, height: 28 },
      });
    } finally {
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: origElementFromPoint,
      });
    }
  });

  it("normalizes untrusted inspection payloads safely without throwing", () => {
    expect(normalizeElementAnnotationTarget(null)).toBeNull();
    expect(normalizeElementAnnotationTarget({})).toBeNull();
    expect(normalizeElementAnnotationTarget({ rect: { x: Number.NaN, y: 0, width: 10, height: 10 } })).toBeNull();

    const normalized = normalizeElementAnnotationTarget({
      componentName: "PricingCard",
      source: { fileName: "src/PricingCard.tsx", lineNumber: 24, columnNumber: 4 },
      ownerStack: [
        { name: "PricingCard", source: { fileName: "src/PricingCard.tsx", lineNumber: 24 } },
        { name: "", source: null },
      ],
      tagName: "SECTION",
      selector: '[data-testid="pricing"]',
      ariaRole: "region",
      ariaName: "Pro Plan",
      textPreview: "Pro Plan $29/mo",
      rect: { x: 12, y: 34, width: -5, height: 120 },
    });
    expect(normalized).toEqual({
      componentName: "PricingCard",
      source: { fileName: "src/PricingCard.tsx", lineNumber: 24, columnNumber: 4 },
      ownerStack: [{ name: "PricingCard", source: { fileName: "src/PricingCard.tsx", lineNumber: 24 } }],
      tagName: "section",
      selector: '[data-testid="pricing"]',
      ariaRole: "region",
      ariaName: "Pro Plan",
      textPreview: "Pro Plan $29/mo",
      rect: { x: 12, y: 34, width: 0, height: 120 },
    });
  });

  it("converts coordinates through bordered, padded, and CSS-scaled same-origin iframe content boxes in both directions", () => {
    document.body.innerHTML = `<iframe id="bordered-frame" style="border: 2px solid black; padding: 4px;"></iframe>`;
    const iframe = document.getElementById("bordered-frame")!;
    mockRect(iframe, { left: 100, top: 50, width: 312, height: 212 });
    Object.defineProperty(iframe, "offsetWidth", { configurable: true, value: 312 });
    Object.defineProperty(iframe, "offsetHeight", { configurable: true, value: 212 });

    const innerDoc = document.implementation.createHTMLDocument("child");
    innerDoc.body.innerHTML = `<button id="inner-cta">Inside Frame</button>`;
    const innerBtn = innerDoc.getElementById("inner-cta")!;
    mockRect(innerBtn, { left: 10, top: 20, width: 80, height: 30 });
    function FramedButton() {}
    (innerBtn as unknown as Record<string, unknown>).__reactFiber$frame = {
      type: "button",
      _debugSource: { fileName: "src/FramedButton.tsx", lineNumber: 12 },
      _debugOwner: { type: FramedButton, _debugOwner: null, return: null },
      return: null,
    };

    const innerElementFromPoint = vi.fn(() => innerBtn);
    Object.defineProperty(innerDoc, "elementFromPoint", {
      configurable: true,
      value: innerElementFromPoint,
    });
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      value: innerDoc,
    });

    const origElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: vi.fn(() => iframe),
    });

    try {
      // 1. Bordered + padded iframe (border: 2px, padding: 4px -> content box starts at 106, 56).
      // Parent point (120, 80) -> inner point (14, 24). Inner rect (10, 20, 80, 30) -> outer (116, 76, 80, 30).
      const borderedScript = buildCdpInspectorScript({ x: 120, y: 80 });
      const borderedResult = new Function(`return ${borderedScript}`)();
      expect(innerElementFromPoint).toHaveBeenCalledWith(14, 24);
      expect(borderedResult).toMatchObject({
        componentName: "FramedButton",
        source: { fileName: "src/FramedButton.tsx", lineNumber: 12 },
        selector: "#inner-cta",
        tagName: "button",
        rect: { x: 116, y: 76, width: 80, height: 30 },
      });

      // 2. Clicking on the 2px border at (101, 51) stays on the <iframe> element without descending.
      innerElementFromPoint.mockClear();
      const borderClickScript = buildCdpInspectorScript({ x: 101, y: 51 });
      const borderClickResult = new Function(`return ${borderClickScript}`)();
      expect(innerElementFromPoint).not.toHaveBeenCalled();
      expect(borderClickResult).toMatchObject({
        selector: "#bordered-frame",
        tagName: "iframe",
        rect: { x: 100, y: 50, width: 312, height: 212 },
      });

      // 3. CSS transform: scale(0.5) on a 2px bordered iframe (no padding).
      // Layout size 404x204 -> rendered border-box 202x102 (scale 0.5). Content origin = (100 + 2*0.5, 50 + 2*0.5) = (101, 51).
      // Parent click (111, 61) -> inner ((111 - 101) / 0.5, (61 - 51) / 0.5) = (20, 20).
      // Inner rect (16, 16, 80, 40) -> outer (101 + 8, 51 + 8, 40, 20) = (109, 59, 40, 20).
      iframe.setAttribute("style", "border: 2px solid black; padding: 0px;");
      mockRect(iframe, { left: 100, top: 50, width: 202, height: 102 });
      Object.defineProperty(iframe, "offsetWidth", { configurable: true, value: 404 });
      Object.defineProperty(iframe, "offsetHeight", { configurable: true, value: 204 });
      mockRect(innerBtn, { left: 16, top: 16, width: 80, height: 40 });
      innerElementFromPoint.mockClear();

      const scaledScript = buildCdpInspectorScript({ x: 111, y: 61 });
      const scaledResult = new Function(`return ${scaledScript}`)();
      expect(innerElementFromPoint).toHaveBeenCalledWith(20, 20);
      expect(scaledResult).toMatchObject({
        componentName: "FramedButton",
        selector: "#inner-cta",
        rect: { x: 109, y: 59, width: 40, height: 20 },
      });
    } finally {
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: origElementFromPoint,
      });
    }
  });

  it("degrades cleanly when React fiber getters or exotic Proxies throw during inspection", () => {
    // 1. Fiber with throwing _debugSource getter still resolves componentName from _debugOwner.
    document.body.innerHTML = `<button id="partial-throw" aria-label="Save draft">Save</button>`;
    const partialBtn = document.getElementById("partial-throw")!;
    mockRect(partialBtn, { left: 10, top: 15, width: 80, height: 30 });

    function DraftToolbar() {}
    const partialFiber = {
      type: "button",
      get _debugSource() {
        throw new Error("getter exploded");
      },
      _debugOwner: {
        type: DraftToolbar,
        _debugSource: { fileName: "src/DraftToolbar.tsx", lineNumber: 33 },
        _debugOwner: null,
        return: null,
      },
      return: null,
    };
    (partialBtn as unknown as Record<string, unknown>).__reactFiber$throw1 = partialFiber;

    const partialTarget = extractFiberSourceFromElement(partialBtn);
    expect(partialTarget).toMatchObject({
      componentName: "DraftToolbar",
      source: { fileName: "src/DraftToolbar.tsx", lineNumber: 33 },
      selector: "#partial-throw",
      tagName: "button",
      ariaRole: "button",
      ariaName: "Save draft",
      rect: { x: 10, y: 15, width: 80, height: 30 },
    });

    // 2. Hostile Proxy whose getters all throw degrades cleanly to DOM metadata in both direct and CDP inspection.
    document.body.innerHTML = `<a id="proxy-link" href="/settings">Account settings</a>`;
    const proxyLink = document.getElementById("proxy-link")!;
    mockRect(proxyLink, { left: 20, top: 40, width: 120, height: 24 });

    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error("hostile proxy trap");
        },
      },
    );
    (proxyLink as unknown as Record<string, unknown>).__reactFiber$hostile = hostileProxy;

    const directTarget = extractFiberSourceFromElement(proxyLink);
    expect(directTarget).toMatchObject({
      componentName: null,
      source: null,
      ownerStack: [],
      selector: "#proxy-link",
      tagName: "a",
      ariaRole: "link",
      ariaName: "Account settings",
      rect: { x: 20, y: 40, width: 120, height: 24 },
    });

    const cdpScript = buildCdpInspectorScript({ selector: "#proxy-link" });
    const cdpTarget = new Function(`return ${cdpScript}`)();
    expect(cdpTarget).toMatchObject({
      componentName: null,
      source: null,
      ownerStack: [],
      selector: "#proxy-link",
      tagName: "a",
      ariaRole: "link",
      ariaName: "Account settings",
      rect: { x: 20, y: 40, width: 120, height: 24 },
    });
  });
});
