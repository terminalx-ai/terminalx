import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openExternalWebUrl: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "0.2.43") }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: mocks.openExternalWebUrl }));

import { SendFeedbackDialog } from "./SendFeedbackDialog";
import { openSendFeedback } from "@/lib/localDiagnostics";
import { dismissError, getErrorToasts } from "@/lib/errorToasts";

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.openExternalWebUrl.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  for (const toast of getErrorToasts()) dismissError(toast.id);
});

describe("SendFeedbackDialog (PRO-142)", () => {
  it("opens with version filled in, accepts up to 5 images, submits and shows confirmation toast", async () => {
    mocks.invoke.mockResolvedValue({ submitted: true });

    render(<SendFeedbackDialog />);
    act(openSendFeedback);

    await waitFor(() => {
      expect(screen.getByTestId("feedback-version").textContent).toContain("0.2.43");
    });

    const input = screen.getByLabelText("Attach images") as HTMLInputElement;
    const files = Array.from({ length: 6 }, (_, i) => new File(["png"], `shot-${i + 1}.png`, { type: "image/png" }));
    await act(async () => {
      fireEvent.change(input, { target: { files } });
    });

    await waitFor(() => {
      expect(screen.getByText(/Attach images · up to 5 \(5\/5\)/)).toBeTruthy();
    });
    expect(screen.getByRole("alert").textContent).toContain("up to 5 images");

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Control socket timed out after sleep" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
    });

    expect(mocks.invoke).toHaveBeenCalledWith("local_diagnostics_send_feedback", {
      submission: expect.objectContaining({
        message: "Control socket timed out after sleep",
        includeLogs: true,
        attachments: expect.arrayContaining([expect.objectContaining({ name: "shot-1.png", mimeType: "image/png" })]),
      }),
    });
    expect(mocks.openExternalWebUrl).not.toHaveBeenCalled();
    expect(getErrorToasts().some((toast) => toast.title === "Thanks, your feedback was sent")).toBe(true);
  });

  it("falls back cleanly to opening a pre-filled GitHub issue URL when endpoint is unconfigured", async () => {
    const fallbackUrl = "https://github.com/terminalx-ai/terminalx/issues/new?title=Feedback&body=v0.2.43";
    mocks.invoke.mockResolvedValue({ submitted: false, fallbackUrl });

    render(<SendFeedbackDialog />);
    act(openSendFeedback);

    await screen.findByLabelText("Message");
    fireEvent.click(screen.getByRole("checkbox", { name: /Include recent logs/i }));
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Offline bug report" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
    });

    expect(mocks.invoke).toHaveBeenCalledWith("local_diagnostics_send_feedback", {
      submission: {
        message: "Offline bug report",
        includeLogs: false,
        attachments: [],
      },
    });
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(fallbackUrl);
    expect(getErrorToasts().some((toast) => toast.title === "Thanks, your feedback was sent")).toBe(true);
  });
});
