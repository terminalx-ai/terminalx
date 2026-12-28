import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rotateSecret, copyText, showError } = vi.hoisted(() => ({
  rotateSecret: vi.fn(),
  copyText: vi.fn(),
  showError: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: { cloudAutomationRotateWebhookSecret: rotateSecret },
}));
vi.mock("@/lib/clipboard", () => ({ copyText }));
vi.mock("@/lib/errorToasts", () => ({ showError }));
vi.mock("./CloudAutomationScope", () => ({
  useAutomationFence: () => () => () => true,
}));

const { WebhookDetails, WebhookSecretDialog } = await import("./WebhookDetails");

beforeEach(() => {
  rotateSecret.mockReset();
  copyText.mockReset().mockResolvedValue(undefined);
  showError.mockReset();
});

afterEach(cleanup);

describe("WebhookDetails & WebhookSecretDialog", () => {
  it("copies webhook secret and closes disclosure dialog cleanly", async () => {
    const onClose = vi.fn();
    render(<WebhookSecretDialog secret="whsec_live_12345" onClose={onClose} />);
    const dialog = screen.getByTestId("webhook-secret");
    expect(dialog.textContent).toContain("whsec_live_12345");

    fireEvent.click(within(dialog).getByRole("button", { name: /Copy secret/ }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("whsec_live_12345"));
    expect(await within(dialog).findByText("Copied")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("copies webhook URL, handles rotation error, and rotates secret with one-time disclosure", async () => {
    const onRotated = vi.fn();
    rotateSecret
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce({
        webhookTrigger: { url: "https://hooks.terminalx.ai/h/1", secretUpdatedAt: Date.now() },
        webhookSecret: "whsec_rotated_999",
      });

    render(
      <WebhookDetails
        trigger={{ url: "https://hooks.terminalx.ai/h/1", secretUpdatedAt: null }}
        orgId="org-1"
        scheduleId="sched-1"
        disabled={false}
        onRotated={onRotated}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Copy URL/ }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("https://hooks.terminalx.ai/h/1"));

    fireEvent.click(screen.getByRole("button", { name: /Rotate secret/ }));
    const confirm = screen.getByTestId("webhook-rotate-confirm");
    fireEvent.click(within(confirm).getByRole("button", { name: "Rotate secret" }));
    expect((await within(confirm).findByRole("alert")).textContent).toContain("Could not rotate the webhook secret");

    fireEvent.click(within(confirm).getByRole("button", { name: "Rotate secret" }));
    const disclosure = await screen.findByTestId("webhook-secret");
    expect(disclosure.textContent).toContain("whsec_rotated_999");
    expect(onRotated).toHaveBeenCalledOnce();
    expect(showError).toHaveBeenCalledWith(expect.any(String), undefined, expect.objectContaining({ title: "Webhook secret rotated", tone: "success", stays: true }));

    fireEvent.click(within(disclosure).getByRole("button", { name: "Done" }));
    expect(screen.queryByText("whsec_rotated_999")).toBeNull();
    expect(screen.getByText("New secret · just now")).toBeTruthy();
  });
});
