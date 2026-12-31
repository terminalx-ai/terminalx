import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const heard = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, tell: (event: { payload: unknown }) => void) => { heard.set(name, tell); return () => heard.delete(name); },
}));
vi.mock("@/lib/appWindow", () => ({ inAppWindow: () => true }));

import { NoticeColumn } from "@/components/ui/NoticeColumn";
import { UnsavedSessionsNotice } from "./UnsavedSessionsNotice";

const say = (name: string, payload: unknown) => act(() => heard.get(name)!({ payload }));
afterEach(cleanup);

describe("UnsavedSessionsNotice", () => {
  it("stays while changes are not saved, says what to do about a full disk, and goes once they are", async () => {
    render(<NoticeColumn><UnsavedSessionsNotice /></NoticeColumn>);
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    say("sessions_unsaved", { problem: "write index: No space left on device (os error 28)" });
    expect(screen.getByRole("alert").textContent).toContain("The disk is full. Free some space");
    say("sessions_unsaved", { problem: "write index: Access is denied. (os error 5)" });
    expect(screen.getByRole("alert").textContent).not.toContain("disk is full");
    say("sessions_unsaved", { problem: null });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("goes when the background program starts again, which holds nothing unsaved", async () => {
    render(<NoticeColumn><UnsavedSessionsNotice /></NoticeColumn>);
    await act(async () => {});
    say("sessions_unsaved", { problem: "no" });
    expect(screen.getByRole("alert")).toBeTruthy();
    say("local_runtime_reattached", null);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("can be closed, since it lies over the message box, and comes back for a new failure", async () => {
    render(<NoticeColumn><UnsavedSessionsNotice /></NoticeColumn>);
    await act(async () => {});
    say("sessions_unsaved", { problem: "no" });
    fireEvent.click(screen.getByRole("button", { name: /dismiss|close/i }));
    say("sessions_unsaved", { problem: "no" });
    expect(screen.queryByRole("alert")).toBeNull();
    say("sessions_unsaved", { problem: null });
    say("sessions_unsaved", { problem: "no" });
    expect(screen.getByRole("alert")).toBeTruthy();
    say("sessions_unsaved", { problem: null });
  });
});
