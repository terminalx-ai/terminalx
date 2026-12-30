import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ selectSession: vi.fn(), setActiveTab: vi.fn(async () => {}), sessions: [] as SessionEntry[] }));
vi.mock("@/lib/sessions", () => ({
  selectSession: mocks.selectSession,
  setActiveTab: mocks.setActiveTab,
  useSessionStore: () => ({ sessions: mocks.sessions }),
  useSessionSelector: (selector: (store: { sessions: SessionEntry[] }) => unknown) => selector({ sessions: mocks.sessions }),
}));

import { ForkedFromLine, useParentChat } from "./ForkedFromLine";

afterEach(() => { cleanup(); mocks.selectSession.mockClear(); mocks.setActiveTab.mockClear(); });

const parent = { id: "parent", title: "Swarm Text Analysis", tabs: [{ id: "first" }, { id: "second" }] } as unknown as SessionEntry;

function Line({ sessionId, tabId, title }: { sessionId?: string | null; tabId?: string | null; title: string }) {
  const open = useParentChat({ sessionId, tabId });
  return <ForkedFromLine title={title} onOpen={open} />;
}

describe("the Forked from line", () => {
  it("names the parent chat as a link that opens it, at the conversation it came from", () => {
    mocks.sessions = [parent];
    render(<Line sessionId="parent" tabId="second" title="Swarm Text Analysis" />);
    const line = screen.getByTestId("forked-from");
    expect(line.textContent).toBe("Forked from Swarm Text Analysis");
    expect(line.querySelector('[data-icon="fork"]')).toBeTruthy();
    const link = screen.getByRole("button", { name: "Open Swarm Text Analysis" });
    expect(link.querySelector('[data-icon="open"]')).toBeTruthy();
    fireEvent.click(link);
    expect(mocks.selectSession).toHaveBeenCalledWith("parent");
    expect(mocks.setActiveTab).toHaveBeenCalledWith("parent", "second");
  });

  it("finds the parent chat from its tab alone, as a fork records only the tab", () => {
    mocks.sessions = [parent];
    render(<Line tabId="first" title="Swarm Text Analysis" />);
    fireEvent.click(screen.getByRole("button", { name: "Open Swarm Text Analysis" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("parent");
    expect(mocks.setActiveTab).toHaveBeenCalledWith("parent", "first");
  });

  it("shows the title as plain text when the parent chat is gone", () => {
    mocks.sessions = [];
    render(<Line sessionId="parent" tabId="second" title="Swarm Text Analysis" />);
    expect(screen.getByTestId("forked-from").textContent).toBe("Forked from Swarm Text Analysis");
    expect(screen.queryByRole("button")).toBeNull();
  });
});
