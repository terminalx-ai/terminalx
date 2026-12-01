import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyShareLinkButton } from "./CloudShareDialog";
import { OrgMark } from "@/components/layout/OrgMark";

const copyText = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clipboard", () => ({ copyText }));

beforeEach(() => {
  copyText.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("Share dialog Copy link button & OrgMark avatar (PRO-163)", () => {
  it("copies the workspace browser link from the Share dialog button", async () => {
    render(<CopyShareLinkButton url="https://console.terminalx.ai/o/acme-team/w/19" />);
    const button = screen.getByRole("button", { name: "Copy link" });
    fireEvent.click(button);
    expect(copyText).toHaveBeenCalledWith("https://console.terminalx.ai/o/acme-team/w/19");
    expect(await screen.findByText("Copied")).toBeTruthy();
  });

  it("renders organization avatar image when avatarUrl is set and falls back to initial otherwise", () => {
    const view = render(<OrgMark name="Acme" avatarUrl="data:image/webp;base64,AAAA" />);
    const img = screen.getByTestId("cloud-org-mark");
    expect(img.tagName).toBe("IMG");
    expect(img.getAttribute("src")).toBe("data:image/webp;base64,AAAA");
    view.unmount();

    render(<OrgMark name="Acme" avatarUrl={null} />);
    const span = screen.getByTestId("cloud-org-mark");
    expect(span.tagName).toBe("SPAN");
    expect(span.textContent).toBe("A");
  });
});
