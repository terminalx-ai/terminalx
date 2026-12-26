// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutoPrView } from "@mobile/data/host-api";

vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: any) => <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>;
  return {
    useColorScheme: () => "dark", StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Platform: { OS: "ios", select: ({ ios }: any) => ios },
    View: Box, Text: Box, Modal: ({ visible, children }: any) => (visible ? <div role="dialog">{children}</div> : null),
    ScrollView: Box,
    Pressable: ({ children, onPress, accessibilityLabel }: any) => <button type="button" aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
    Switch: ({ value, onValueChange, disabled, accessibilityLabel }: any) => <input type="checkbox" aria-label={accessibilityLabel} checked={value} disabled={disabled} onChange={() => onValueChange?.(!value)} />,
  };
});
vi.mock("lucide-react-native", () => ({ Eye: () => null, GitBranch: () => null, GitMerge: () => null, GitPullRequestCreate: () => null, X: () => null }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: { accent: "#00f", muted: "#888", ink: "#fff", raised: "#111", border: "#333", danger: "#f00" } }) }));

import { AutoPrSheet, autoPrActive, autoPrLabel } from "./AutoPrSheet";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const draw = (element: ReactElement) => act(() => root.render(element));
const box = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

const view = (patch: Partial<AutoPrView> = {}): AutoPrView => ({ on: true, resolveConflicts: true, autoMerge: true, running: false, ...patch });

it("lists the four steps, and asks the Mac for what is switched", () => {
  const onChange = vi.fn();
  draw(<AutoPrSheet visible view={view()} canChange onChange={onChange} onClose={() => {}} />);
  for (const step of ["Create pull request", "Review pull request", "Resolve conflicts", "Merge pull request"]) expect(container.textContent).toContain(step);
  act(() => box("Merge pull request").click());
  expect(onChange).toHaveBeenLastCalledWith({ autoMerge: false });
  act(() => box("Auto PR").click());
  expect(onChange).toHaveBeenLastCalledWith({ on: false });
});

it("says why it cannot be used, or why merging is not its to change", () => {
  draw(<AutoPrSheet visible view={view({ unavailable: "You are working on main itself." })} canChange onChange={() => {}} onClose={() => {}} />);
  expect(container.textContent).toContain("You are working on main itself.");
  expect(box("Merge pull request")).toBeNull();
  draw(<AutoPrSheet visible view={view({ autoMerge: false, mergeLocked: "This project has a person merge" })} canChange onChange={() => {}} onClose={() => {}} />);
  expect(container.textContent).toContain("This project has a person merge");
  expect(box("Merge pull request").disabled).toBe(true);
});

it("promises a merge only where it makes one", () => {
  const said = (shown: AutoPrView, from?: "firstCommit") => { draw(<AutoPrSheet visible view={shown} canChange from={from} onChange={() => {}} onClose={() => {}} />); return container.textContent; };
  expect(said(view())).toContain("From your next message, this session's work goes all the way to a merged pull request.");
  expect(said(view(), "firstCommit")).toContain("The first finished commit goes all the way to a merged pull request.");
  for (const mine of [view({ autoMerge: false }), view({ mergeLocked: "This project has a person merge" })]) expect(said(mine)).toContain("goes to a reviewed pull request. You merge it.");
});

it("says why it is off where the Mac gives a reason, and nothing of a run that was stopped", () => {
  const said = (shown: AutoPrView) => { draw(<AutoPrSheet visible view={shown} canChange onChange={() => {}} onClose={() => {}} />); return container.textContent; };
  const note = "Off. This session's automation says what happens to its work.";
  expect(said(view({ on: false, note }))).toContain(note);
  expect(box("Auto PR").disabled).toBe(false);
  expect(said(view({ on: false }))).toContain("the pull request is yours to open");
  expect(said(view({ on: false, running: true, note: "Reviewing." }))).toContain("the pull request is yours to open");
  // Nobody here stopped this one: why, and what to press.
  const stopped = "Autopilot stopped because this folder is on code from sam/app; press Resume, or turn on Auto PR, to let it work on that code.";
  expect(said(view({ on: false, running: true, note: stopped }))).toContain(stopped);
});

it("is named for assistive technology by how it stands", () => {
  expect([view(), view({ on: false }), view({ unavailable: "x" })].map((v) => [autoPrLabel(v), autoPrActive(v)])).toEqual([
    ["Auto PR: on", true], ["Auto PR: off", false], ["Auto PR: not available here", false],
  ]);
});
