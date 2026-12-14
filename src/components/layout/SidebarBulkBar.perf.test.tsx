import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ deleteSession: vi.fn(async () => {}), confirm: vi.fn(async () => true) }));
vi.mock("@/lib/sessions", () => ({ archiveSessions: vi.fn(async () => {}), deleteSession: mocks.deleteSession }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: mocks.confirm, chooseInApp: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: {}, errorMessage: (error: unknown) => String(error) }));
vi.mock("@/lib/dialogs", () => ({ openWorkspaceDelete: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn() }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));

import { SidebarBulkBar } from "./SidebarBulkBar";
import { clearPicked } from "@/lib/rowSelection";

const sessions = Array.from({ length: 1000 }, (_, i) => ({ id: `s-${i}`, title: `Session ${i}`, archived: false, projectPath: "/repo", cwd: "/repo", tabs: [] } as unknown as SessionEntry));
function Sidebar({ rows }: { rows: SessionEntry[] }) {
  const list = useRef<HTMLElement | null>(null);
  return <><nav ref={list} data-testid="rows">{rows.map((session) => <div key={session.id} data-row-sessions={session.id}>{session.title}</div>)}</nav><SidebarBulkBar sessions={rows} listRef={list} /></>;
}
afterEach(() => { cleanup(); clearPicked(); vi.restoreAllMocks(); mocks.deleteSession.mockClear(); mocks.confirm.mockClear(); });

it("retains selected rows when a modal makes the surrounding app inert, but still excludes collapsed rows", async () => {
  const view = render(<Sidebar rows={sessions.slice(0, 3)} />);
  const list = screen.getByTestId("rows");
  list.lastElementChild!.setAttribute("aria-hidden", "true");
  fireEvent.click(screen.getByRole("button", { name: "Select sessions" }));
  fireEvent.click(screen.getByRole("button", { name: "Select all shown" }));
  expect(screen.getByRole("toolbar", { name: "2 conversations selected" })).toBeTruthy();
  mocks.confirm.mockImplementationOnce(async () => {
    view.container.setAttribute("aria-hidden", "true");
    view.container.setAttribute("inert", "");
    // The dialog resolves before it has finished closing.
    return true;
  });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /Delete/ })));
  expect(mocks.deleteSession.mock.calls).toEqual([["s-0"], ["s-1"]]);
});

it("does no sidebar DOM scans for inactive refreshes and a constant number for 1,000 deletion targets", async () => {
  const view = render(<Sidebar rows={sessions} />);
  const list = screen.getByTestId("rows");
  const scans = vi.spyOn(list, "querySelectorAll");
  for (let i = 0; i < 60; i++) view.rerender(<Sidebar rows={sessions.map((session) => ({ ...session, modified: String(i) }))} />);
  expect(scans).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Select sessions" }));
  expect(scans.mock.calls.filter(([selector]) => selector === "[data-row-sessions]").length).toBeLessThanOrEqual(2);
  fireEvent.click(screen.getByRole("button", { name: "Select all shown" }));
  expect(screen.getByRole("toolbar", { name: "1000 conversations selected" })).toBeTruthy();
  scans.mockClear();
  await act(async () => fireEvent.click(within(screen.getByTestId("sidebar-bulk-bar")).getByRole("button", { name: /Delete/ })));
  expect(mocks.deleteSession).toHaveBeenCalledTimes(1000);
  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  expect(scans.mock.calls.filter(([selector]) => selector === "[data-row-sessions]").length).toBe(3);
  expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
});
