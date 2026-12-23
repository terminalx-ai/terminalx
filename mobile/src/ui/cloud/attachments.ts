import { decodedBase64ByteLength } from "@mobile/cloud/outbox";
import {
  CLOUD_ALLOWED_IMAGE_TYPES,
  CLOUD_MAX_IMAGE_BYTES,
  CLOUD_MAX_IMAGES,
  type CloudImageAttachment,
} from "@mobile/cloud/workspace";
import { clipboardImage } from "@mobile/ui/clipboard-image";
import { resolveImageAttachmentMeta } from "@mobile/ui/image-mime";

export interface CloudComposerAttachment {
  id: string;
  uri: string;
  name: string;
  mediaType: string;
  /** Base64-encoded payload (no data: prefix). */
  data: string;
  size: number;
  isImage: boolean;
}

export interface PickAttachmentsOutcome {
  items: CloudComposerAttachment[];
  error: string | null;
}

const IMAGE_MIME_SET: ReadonlySet<string> = new Set(CLOUD_ALLOWED_IMAGE_TYPES);

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function inferMediaType(name: string, mimeType?: string | null): string {
  const normalized = mimeType?.toLowerCase().trim();
  if (normalized && normalized !== "application/octet-stream") return normalized;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MIME[ext] ?? normalized ?? "application/octet-stream";
}

export function isAllowedCloudImageType(mediaType: string): boolean {
  return IMAGE_MIME_SET.has(mediaType.toLowerCase());
}

export function normalizeCloudAttachmentId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "");
  if (cleaned.length >= 8 && cleaned.length <= 128) return cleaned;
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.replace(/[^A-Za-z0-9_-]/g, "");
  return `att_${cleaned}_${suffix}`.slice(0, 64);
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

async function readBase64FromUri(uri: string): Promise<string> {
  const { File: ExpoFile } = await import("expo-file-system");
  return new ExpoFile(uri).base64();
}

interface RawPickedAsset {
  id: string;
  uri: string;
  name: string;
  mimeType?: string | null;
  size?: number | null;
  base64?: string | null;
}

export async function processPickedAssets(
  existing: readonly CloudComposerAttachment[],
  assets: readonly RawPickedAsset[],
): Promise<PickAttachmentsOutcome> {
  const items: CloudComposerAttachment[] = [];
  let error: string | null = null;
  let totalBytes = existing.reduce((sum, entry) => sum + entry.size, 0);

  for (const asset of assets) {
    if (existing.length + items.length >= CLOUD_MAX_IMAGES) {
      error = `You can attach up to ${CLOUD_MAX_IMAGES} items per message.`;
      break;
    }
    const declaredMediaType = inferMediaType(asset.name, asset.mimeType);
    const declaredSize = asset.size ?? 0;
    if (declaredSize > CLOUD_MAX_IMAGE_BYTES) {
      error = `${asset.name} exceeds the 5 MB limit.`;
      continue;
    }
    const rawBase64 = (asset.base64 ?? (await readBase64FromUri(asset.uri))).replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
    const { mediaType, name } = resolveImageAttachmentMeta(rawBase64, declaredMediaType, asset.name);
    const isImage = isAllowedCloudImageType(mediaType);
    const actualSize = decodedBase64ByteLength(rawBase64) || declaredSize;
    if (actualSize <= 0) {
      error = `${name} is empty.`;
      continue;
    }
    if (actualSize > CLOUD_MAX_IMAGE_BYTES || totalBytes + actualSize > CLOUD_MAX_IMAGE_BYTES * CLOUD_MAX_IMAGES) {
      error = `${name} exceeds the 5 MB attachment limit.`;
      continue;
    }
    totalBytes += actualSize;
    items.push({
      id: normalizeCloudAttachmentId(asset.id),
      uri: asset.uri,
      name,
      mediaType,
      data: rawBase64,
      size: actualSize,
      isImage,
    });
  }

  return { items, error };
}

/** Pick photos from the device library (PRO-632, board 32.01). */
export async function pickCloudPhotos(existing: readonly CloudComposerAttachment[]): Promise<PickAttachmentsOutcome> {
  const ImagePicker = await import("expo-image-picker");
  const remaining = Math.max(1, CLOUD_MAX_IMAGES - existing.length);
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: true,
    selectionLimit: remaining,
    quality: 0.7,
    base64: true,
  });
  if (result.canceled || !result.assets?.length) return { items: [], error: null };
  return processPickedAssets(
    existing,
    result.assets.map((asset, index) => ({
      id: `${asset.assetId ?? asset.uri}-${index}`,
      uri: asset.uri,
      name: asset.fileName?.replace(/\.(heic|heif|png)$/i, ".jpg") ?? `Photo ${index + 1}.jpg`,
      mimeType: asset.base64 ? "image/jpeg" : asset.mimeType,
      size: asset.fileSize ?? null,
      base64: asset.base64,
    })),
  );
}

/** Capture a photo with the device camera via `launchCameraAsync` (PRO-632, board 32.01). */
export async function takeCloudPhoto(existing: readonly CloudComposerAttachment[]): Promise<PickAttachmentsOutcome> {
  const ImagePicker = await import("expo-image-picker");
  if (typeof ImagePicker.requestCameraPermissionsAsync === "function") {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      return { items: [], error: "Allow camera access for TerminalX in Settings to take a photo." };
    }
  }
  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: ["images"],
    quality: 0.7,
    base64: true,
  });
  if (result.canceled || !result.assets?.length) return { items: [], error: null };
  const asset = result.assets[0]!;
  return processPickedAssets(existing, [
    {
      id: `cam-${Date.now().toString(36)}`,
      uri: asset.uri,
      name: asset.fileName?.replace(/\.(heic|heif|png)$/i, ".jpg") ?? "Camera photo.jpg",
      mimeType: asset.base64 ? "image/jpeg" : asset.mimeType,
      size: asset.fileSize ?? null,
      base64: asset.base64,
    },
  ]);
}

/** Pick files from the system document picker (PRO-632, board 32.01). */
export async function pickCloudFiles(existing: readonly CloudComposerAttachment[]): Promise<PickAttachmentsOutcome> {
  const DocumentPicker = await import("expo-document-picker");
  const result = await DocumentPicker.getDocumentAsync({
    type: "*/*",
    multiple: true,
    copyToCacheDirectory: true,
    base64: true,
  });
  if (result.canceled || !result.assets?.length) return { items: [], error: null };
  return processPickedAssets(
    existing,
    result.assets.map((asset, index) => ({
      id: `${asset.uri}-${asset.lastModified ?? index}-${index}`,
      uri: asset.uri,
      name: asset.name,
      mimeType: asset.mimeType,
      size: asset.size ?? null,
      base64: (asset as { base64?: string | null }).base64 ?? null,
    })),
  );
}

/** Paste an image from the system clipboard (PRO-632, board 32.01). */
export async function pasteCloudImage(existing: readonly CloudComposerAttachment[]): Promise<PickAttachmentsOutcome> {
  const data = await clipboardImage();
  if (!data) return { items: [], error: "There is no image on the clipboard to paste." };
  return processPickedAssets(existing, [
    {
      id: `paste-${Date.now().toString(36)}`,
      uri: `data:image/jpeg;base64,${data}`,
      name: "Pasted image.jpg",
      mimeType: "image/jpeg",
      size: null,
      base64: data,
    },
  ]);
}

export function toCloudImageAttachments(attachments: readonly CloudComposerAttachment[]): CloudImageAttachment[] {
  return attachments
    .filter((entry) => entry.isImage)
    .map((entry) => ({
      id: entry.id,
      data: entry.data,
      mediaType: entry.mediaType,
      name: entry.name,
    }));
}
