import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LinkedDirsBar, shortFolderPath } from "./LinkedDirsBar";

afterEach(cleanup);

describe("LinkedDirsBar", () => {
  it("shortens macOS and Linux home paths cleanly", () => {
    expect(shortFolderPath("/Users/alice/code/app")).toBe("~/code/app");
    expect(shortFolderPath("/home/bob/work")).toBe("~/work");
    expect(shortFolderPath("C:\\Users\\bob\\code\\app")).toBe("~/code/app");
    expect(shortFolderPath("/private/tmp/tx-user-preview/.raccoon/swarms/swarm-123")).toBe(
      "/private/tmp/tx-user-preview/.raccoon/swarms/swarm-123",
    );
  });

  it("stays hidden inside the chat composer even when linked directories are present", () => {
    const onRemove = vi.fn();
    const { container } = render(
      <LinkedDirsBar
        dirs={[
          "/private/tmp/tx-user-preview-wave7/.raccoon/swarms/swarm-3a8d66452d4f410ca13d2d9cfa",
          "/Users/alice/code/shared",
        ]}
        onRemove={onRemove}
      />,
    );

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("linked-dirs-bar")).toBeNull();
    expect(screen.queryByTestId("linked-dir-chip")).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });
});
