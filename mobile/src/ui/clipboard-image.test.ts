import { beforeEach, describe, expect, it, vi } from "vitest";

const clipboard = vi.hoisted(() => ({ hasImageAsync: vi.fn(), getImageAsync: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-clipboard", () => clipboard);
const { clipboardImage, pasteFromMenu } = await import("./clipboard-image");

beforeEach(() => {
  clipboard.hasImageAsync.mockReset();
  clipboard.getImageAsync.mockReset();
});

describe("pasting an image from the clipboard", () => {
  it("is offered from the + button on Android only, where the keyboard does not hand images over", () => {
    expect(pasteFromMenu("android")).toBe(true);
    expect(pasteFromMenu("ios")).toBe(false);
  });

  it("takes the image as JPEG, without its data: prefix", async () => {
    clipboard.hasImageAsync.mockResolvedValue(true);
    clipboard.getImageAsync.mockResolvedValue({ data: "data:image/jpeg;base64,anBn", size: { width: 1, height: 1 } });
    await expect(clipboardImage()).resolves.toBe("anBn");
    expect(clipboard.getImageAsync).toHaveBeenCalledWith({ format: "jpeg", jpegQuality: 0.7 });
  });

  it("takes out the line breaks Android puts in the base64, which the computer refuses", async () => {
    clipboard.hasImageAsync.mockResolvedValue(true);
    clipboard.getImageAsync.mockResolvedValue({ data: "data:image/jpeg;base64,anBn\nanBn\r\nanBn\n", size: { width: 1, height: 1 } });
    await expect(clipboardImage()).resolves.toBe("anBnanBnanBn");
  });

  it("finds nothing when the clipboard holds no image", async () => {
    clipboard.hasImageAsync.mockResolvedValue(false);
    await expect(clipboardImage()).resolves.toBeNull();
    expect(clipboard.getImageAsync).not.toHaveBeenCalled();
    clipboard.hasImageAsync.mockResolvedValue(true);
    clipboard.getImageAsync.mockResolvedValue(null);
    await expect(clipboardImage()).resolves.toBeNull();
  });
});
