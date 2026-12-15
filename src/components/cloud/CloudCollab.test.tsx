import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";

const mocks = vi.hoisted(() => ({
  collab: {
    available: true,
    participants: [] as Array<{ userId: string; role: string; canApprove: boolean; activity: string; surfaces: number; tabId: string | null }>,
    you: { userId: "me", role: "manager" as const, canApprove: true },
    notes: {} as Record<string, { loaded: boolean; notes: Array<{ id: string; authorId: string; text: string; createdAt: number }> }>,
  },
  loadNotes: vi.fn(),
  postNote: vi.fn(),
  setNotesOpen: vi.fn(),
  acquireLease: vi.fn(),
  releaseLease: vi.fn(),
  takeOverLease: vi.fn(),
  resources: {
    resources: null as {
      storage?: { availableBytes: number; totalBytes: number; availableInodes: number; totalInodes: number } | null;
      memory?: { availableBytes: number; totalBytes: number } | null;
    } | null,
    memoryWarning: false,
  },
}));

vi.mock("@/lib/featureFlags", () => ({ featureFlags: { teamRoster: "team.roster.v1" }, useFeatureFlag: () => false }));
vi.mock("@/lib/organizationRoster", async (original) => ({
  ...(await original<typeof import("@/lib/organizationRoster")>()),
  readOrganizationRoster: vi.fn(async () => undefined),
  useOrganizationRoster: () => ({ roster: null, error: null }),
}));
vi.mock("@/lib/cloudPeople", async (original) => ({
  ...(await original<typeof import("@/lib/cloudPeople")>()),
  usePeople: () => (id: string) => `User ${id}`,
}));
vi.mock("@/lib/cloudCollab", async (original) => ({
  ...(await original<typeof import("@/lib/cloudCollab")>()),
  useCollab: () => mocks.collab,
  loadNotes: mocks.loadNotes,
  postNote: mocks.postNote,
  setNotesOpen: mocks.setNotesOpen,
  acquireLease: mocks.acquireLease,
  releaseLease: mocks.releaseLease,
  takeOverLease: mocks.takeOverLease,
}));
vi.mock("@/lib/cloudResources", async (original) => ({
  ...(await original<typeof import("@/lib/cloudResources")>()),
  useCloudResources: () => mocks.resources,
}));

import { AccessChip, LeaseBar, NotesPanel, ParticipantsBar, PresenceAvatars, ShareBadge } from "./CloudCollab";
import { CloudResourceNotice } from "./CloudResourceNotice";

const fakeClient = {} as WorkspaceRpcClient;

beforeEach(() => {
  mocks.collab = {
    available: true,
    participants: [],
    you: { userId: "me", role: "manager", canApprove: true },
    notes: {},
  };
  mocks.loadNotes.mockReset().mockResolvedValue(undefined);
  mocks.postNote.mockReset().mockResolvedValue(undefined);
  mocks.setNotesOpen.mockReset();
  mocks.acquireLease.mockReset().mockResolvedValue(undefined);
  mocks.releaseLease.mockReset().mockResolvedValue(undefined);
  mocks.takeOverLease.mockReset().mockResolvedValue(undefined);
  mocks.resources = { resources: null, memoryWarning: false };
});

afterEach(cleanup);

describe("CloudCollab polish", () => {
  it("caps ParticipantsBar visible chips at 3 with a +N overflow badge", () => {
    mocks.collab.participants = [
      { userId: "u1", role: "driver", canApprove: false, activity: "idle", surfaces: 1, tabId: null },
      { userId: "u2", role: "viewer", canApprove: false, activity: "idle", surfaces: 1, tabId: null },
      { userId: "u3", role: "driver", canApprove: true, activity: "typing", surfaces: 1, tabId: null },
      { userId: "u4", role: "viewer", canApprove: false, activity: "idle", surfaces: 1, tabId: null },
      { userId: "u5", role: "manager", canApprove: true, activity: "idle", surfaces: 1, tabId: null },
    ];
    render(<ParticipantsBar collabKey="cloud:org-a:ws-1" you={mocks.collab.you} tabLabel={() => null} />);
    expect(screen.getAllByTestId("cloud-participant")).toHaveLength(3);
    const overflow = screen.getByTestId("cloud-participants-overflow");
    expect(overflow.textContent).toBe("+2");
    expect(overflow.title).toContain("User u4");
    expect(overflow.title).toContain("User u5");
  });

  it("uses chrome cutout ring on PresenceAvatars, hairline border on AccessChip, and tabular-nums on ShareBadge", () => {
    mocks.collab.participants = [
      { userId: "u1", role: "driver", canApprove: false, activity: "idle", surfaces: 1, tabId: null },
      { userId: "u2", role: "driver", canApprove: false, activity: "typing", surfaces: 1, tabId: null },
    ];
    render(
      <>
        <PresenceAvatars collabKey="cloud:org-a:ws-1" you={mocks.collab.you} />
        <AccessChip you={{ userId: "u1", role: "viewer", canApprove: false }} />
        <ShareBadge you={{ role: "manager", canApprove: true }} sharedWith={4} />
      </>,
    );
    const avatars = screen.getAllByTestId("session-presence-person");
    expect(avatars[0].className).toContain("ring-chrome");
    expect(avatars[1].className).toContain("ring-accent");
    expect(screen.getByTestId("cloud-access-chip").className).toContain("border-hairline");
    expect(screen.getByTestId("cloud-share-badge").className).toContain("tabular-nums");
  });

  it("renders LeaseBar error with role=alert", async () => {
    mocks.acquireLease.mockRejectedValueOnce({ code: "lease_cooldown" });
    render(
      <LeaseBar
        collabKey="cloud:org-a:ws-1"
        client={fakeClient}
        tabId="t1"
        lease={null}
        turnRunning={false}
        you={mocks.collab.you}
        notesOpen={false}
        onToggleNotes={() => undefined}
        noteCount={0}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Take the wheel" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Try again in two minutes");
  });

  it("clears Loading notes on failure with Retry and supports Mod+Enter submit in NotesPanel", async () => {
    mocks.loadNotes.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
    render(<NotesPanel collabKey="cloud:org-a:ws-1" client={fakeClient} tabId="t1" onClose={() => undefined} />);
    const aside = screen.getByTestId("cloud-agent-notes");
    expect(aside.className).toContain("bg-well");
    expect(aside.className).not.toContain("bg-well/40");
    expect(aside.className).toContain("max-w-[45%]");
    expect(aside.className).toContain("min-w-52");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load notes");
    expect(screen.queryByText("Loading notes…")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mocks.loadNotes).toHaveBeenCalledTimes(2));

    const textarea = screen.getByRole("textbox", { name: "Note for teammates" });
    expect(textarea.className).toContain("focus-visible:ring-2");
    fireEvent.change(textarea, { target: { value: "Check staging logs" } });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    });
    expect(mocks.postNote).toHaveBeenCalledWith("cloud:org-a:ws-1", fakeClient, "t1", "Check staging logs");
  });
});

describe("CloudResourceNotice semantic contrast", () => {
  it("styles low notices with warning surface/foreground and full notices with destructive surface", () => {
    mocks.resources = {
      resources: {
        storage: { availableBytes: 400 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 * 1024, availableInodes: 1000, totalInodes: 10_000 },
        memory: { availableBytes: 256 * 1024 * 1024, totalBytes: 4 * 1024 * 1024 * 1024 },
      },
      memoryWarning: true,
    };
    const { rerender } = render(<CloudResourceNotice workspaceKey="cloud:org-a:ws-1" turn manage />);
    const lowStorage = screen.getByTestId("cloud-storage-notice");
    expect(lowStorage.getAttribute("data-level")).toBe("low");
    expect(lowStorage.className).toContain("border-warning/30");
    expect(lowStorage.className).toContain("bg-warning/10");
    expect(lowStorage.className).toContain("text-foreground");
    expect(lowStorage.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");

    mocks.resources = {
      resources: {
        storage: { availableBytes: 10 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 * 1024, availableInodes: 1000, totalInodes: 10_000 },
        memory: null,
      },
      memoryWarning: false,
    };
    rerender(<CloudResourceNotice workspaceKey="cloud:org-a:ws-1" turn manage />);
    const fullStorage = screen.getByTestId("cloud-storage-notice");
    expect(fullStorage.getAttribute("data-level")).toBe("full");
    expect(fullStorage.className).toContain("border-destructive/30");
    expect(fullStorage.className).toContain("bg-destructive/10");
    expect(fullStorage.className).toContain("text-destructive");
    expect(fullStorage.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });
});
