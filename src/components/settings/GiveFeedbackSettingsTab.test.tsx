import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GiveFeedbackSettingsTab } from "./GiveFeedbackSettingsTab";

const mocks = vi.hoisted(() => ({
  sendLocalFeedback: vi.fn(),
  openExternalWebUrl: vi.fn(),
  showError: vi.fn(),
  openSupportReport: vi.fn(),
}));

vi.mock("@/lib/localDiagnostics", () => ({
  MAX_FEEDBACK_ATTACHMENTS: 5,
  sendLocalFeedback: mocks.sendLocalFeedback,
}));

vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: mocks.openExternalWebUrl,
}));

vi.mock("@/lib/errorToasts", () => ({
  showError: mocks.showError,
}));

vi.mock("@/components/SupportReportDialog", () => ({
  openSupportReport: mocks.openSupportReport,
}));

beforeEach(() => {
  mocks.sendLocalFeedback.mockReset();
  mocks.openExternalWebUrl.mockReset();
  mocks.showError.mockReset();
  mocks.openSupportReport.mockReset();
});

afterEach(cleanup);

describe("GiveFeedbackSettingsTab", () => {
  it("formats line 1 with the category and summary, and omits hidden steps on Feature Request", async () => {
    mocks.sendLocalFeedback.mockResolvedValue({ submitted: true });
    render(<GiveFeedbackSettingsTab />);

    fireEvent.change(screen.getByLabelText("Steps to Reproduce"), {
      target: { value: "1. Open settings" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Feature Request" }));
    expect(screen.queryByLabelText("Steps to Reproduce")).toBeNull();

    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Add keyboard navigation\nMore details here" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit Feedback" }));

    await waitFor(() => expect(mocks.sendLocalFeedback).toHaveBeenCalledTimes(1));
    expect(mocks.sendLocalFeedback).toHaveBeenCalledWith({
      message: "[Feature Request] Add keyboard navigation\n\nMore details here",
      includeLogs: true,
      attachments: [],
    });
    expect(mocks.showError).toHaveBeenCalledWith("", undefined, expect.objectContaining({
      title: "Thanks, your feedback was sent",
      tone: "success",
    }));
  });

  it("opens fallback GitHub URL with an honest draft toast when backend does not submit directly", async () => {
    mocks.sendLocalFeedback.mockResolvedValue({
      submitted: false,
      fallbackUrl: "https://github.com/terminalx-ai/terminalx/issues/new?title=test",
    });
    render(<GiveFeedbackSettingsTab />);

    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Settings search misses item" },
    });
    fireEvent.change(screen.getByLabelText("Steps to Reproduce"), {
      target: { value: "1. Press Cmd+F" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit Feedback" }));

    await waitFor(() => expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(
      "https://github.com/terminalx-ai/terminalx/issues/new?title=test",
    ));
    expect(mocks.sendLocalFeedback).toHaveBeenCalledWith({
      message: "[Bug Report] Settings search misses item\n\nSteps to Reproduce:\n1. Press Cmd+F",
      includeLogs: true,
      attachments: [],
    });
    expect(mocks.showError).toHaveBeenCalledWith("", undefined, expect.objectContaining({
      title: "Opened GitHub issue draft",
    }));
  });

  it("shows an error and keeps form input when neither submitted nor fallbackUrl is returned", async () => {
    mocks.sendLocalFeedback.mockResolvedValue({ submitted: false });
    render(<GiveFeedbackSettingsTab />);

    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Do not lose my text" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit Feedback" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not submit feedback"));
    expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Do not lose my text");
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it("validates image type and size before base64 encoding", async () => {
    render(<GiveFeedbackSettingsTab />);
    const input = screen.getByLabelText("Attach images") as HTMLInputElement;

    const nonImage = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [nonImage] } });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("not an image file"));

    const oversized = new File([new Uint8Array(4 * 1024 * 1024)], "huge.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [oversized] } });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("exceeds the 3.7 MB image limit"));
  });
});
