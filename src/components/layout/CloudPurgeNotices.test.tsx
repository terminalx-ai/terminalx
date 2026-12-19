import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PurgeNotice } from "@/lib/cloudLifecycle";

const mocks = vi.hoisted(() => ({
  notices: [] as PurgeNotice[],
  privacyEnabled: false,
  dismiss: vi.fn(),
}));

vi.mock("@/lib/cloudCatalog", () => ({
  useCloudCatalog: () => ({ notices: mocks.notices }),
  dismissCloudNotice: (notice: PurgeNotice) => {
    mocks.dismiss(notice);
    mocks.notices = mocks.notices.filter((other) => other !== notice);
  },
}));

vi.mock("@/lib/dataPrivacy", () => ({
  useDataPrivacy: () => ({ enabled: mocks.privacyEnabled, managed: false, ready: true }),
}));

import { NoticeColumn } from "@/components/ui/NoticeColumn";
import { CloudPurgeNotices } from "./CloudPurgeNotices";

beforeEach(() => {
  mocks.notices = [];
  mocks.privacyEnabled = false;
  mocks.dismiss.mockClear();
});

afterEach(cleanup);

describe("CloudPurgeNotices", () => {
  it("renders deleted workspace purge notices in the bottom-right NoticeColumn and dismisses via button or Escape", () => {
    const notice: PurgeNotice = { workspaceId: "ws-1", name: "Hello", unsentCommands: 2, unsavedFiles: 1 };
    mocks.notices = [notice];

    const { rerender } = render(
      <NoticeColumn>
        <CloudPurgeNotices />
      </NoticeColumn>,
    );

    const stack = document.querySelector("[data-notice-stack]");
    expect(stack?.getAttribute("data-notice-count")).toBe("1");
    const card = screen.getByTestId("cloud-tombstone-notice");
    expect(card.textContent).toContain("“Hello” was permanently deleted");
    expect(card.textContent).toContain("2 agent messages that never reached it and unsaved edits in 1 file.");

    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    expect(mocks.dismiss).toHaveBeenCalledWith(notice);

    rerender(
      <NoticeColumn>
        <CloudPurgeNotices />
      </NoticeColumn>,
    );
    expect(screen.queryByTestId("cloud-tombstone-notice")).toBeNull();

    mocks.notices = [notice];
    rerender(
      <NoticeColumn>
        <CloudPurgeNotices />
      </NoticeColumn>,
    );
    fireEvent.keyDown(screen.getByTestId("cloud-tombstone-notice"), { key: "Escape" });
    expect(mocks.dismiss).toHaveBeenCalledTimes(2);
  });

  it("clubs multiple purge notices as individual cards inside NoticeColumn", () => {
    mocks.notices = [
      { workspaceId: "ws-1", name: "Hello", unsentCommands: 0, unsavedFiles: 0 },
      { workspaceId: "ws-2", name: "Hello", unsentCommands: 0, unsavedFiles: 0 },
      { workspaceId: "ws-3", name: "Hello", unsentCommands: 0, unsavedFiles: 0 },
    ];

    render(
      <NoticeColumn>
        <CloudPurgeNotices />
      </NoticeColumn>,
    );

    const stack = document.querySelector("[data-notice-stack]");
    expect(screen.getAllByTestId("cloud-tombstone-notice")).toHaveLength(3);
    expect(stack?.getAttribute("data-notice-count")).toBe("3");
    expect(stack?.getAttribute("data-notice-stack-state")).toBe("collapsed");
  });

  it("hides purge notices when data privacy mode is enabled", () => {
    mocks.privacyEnabled = true;
    mocks.notices = [{ workspaceId: "ws-1", name: "Hello", unsentCommands: 0, unsavedFiles: 0 }];

    render(
      <NoticeColumn>
        <CloudPurgeNotices />
      </NoticeColumn>,
    );

    expect(screen.queryByTestId("cloud-tombstone-notice")).toBeNull();
  });
});
