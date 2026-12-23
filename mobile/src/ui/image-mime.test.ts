import { describe, expect, it } from "vitest";
import { alignImageFileName, resolveImageAttachmentMeta, sniffBase64ImageMediaType } from "./image-mime";

describe("image magic-byte MIME sniffing", () => {
  it("detects JPEG, PNG, GIF, and WebP from leading base64 bytes (including data URLs and whitespace)", () => {
    expect(sniffBase64ImageMediaType("/9j/4AAQSkZJRgABAQ==")).toBe("image/jpeg");
    expect(sniffBase64ImageMediaType("data:image/png;base64,\n/9j/4AAQSkZJRgABAQ==")).toBe("image/jpeg");
    expect(sniffBase64ImageMediaType("iVBORw0KGgoAAAANSUhEUg==")).toBe("image/png");
    expect(sniffBase64ImageMediaType("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")).toBe("image/gif");
    expect(sniffBase64ImageMediaType("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=")).toBe("image/webp");
    expect(sniffBase64ImageMediaType("SGVsbG8gd29ybGQ=")).toBeNull();
    expect(sniffBase64ImageMediaType("")).toBeNull();
  });

  it("aligns file extensions for known image MIME types and leaves non-image types alone", () => {
    expect(alignImageFileName("Screenshot.png", "image/jpeg")).toBe("Screenshot.jpg");
    expect(alignImageFileName("IMG_0001.HEIC", "image/jpeg")).toBe("IMG_0001.jpg");
    expect(alignImageFileName("photo", "image/png")).toBe("photo.png");
    expect(alignImageFileName("notes.txt", "text/plain")).toBe("notes.txt");
  });

  it("corrects JPEG base64 mislabeled as image/png and preserves declared type when magic bytes are unknown", () => {
    expect(resolveImageAttachmentMeta("/9j/4AAQSkZJRg==", "image/png", "Screenshot.png")).toEqual({
      mediaType: "image/jpeg",
      name: "Screenshot.jpg",
    });
    expect(resolveImageAttachmentMeta("iVBORw0KGgo=", "image/jpeg", "Photo 1.jpg")).toEqual({
      mediaType: "image/png",
      name: "Photo 1.png",
    });
    expect(resolveImageAttachmentMeta("dGVzdA==", "text/plain", "notes.txt")).toEqual({
      mediaType: "text/plain",
      name: "notes.txt",
    });
  });
});
