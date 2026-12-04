import { Platform } from "react-native";
import * as Clipboard from "expo-clipboard";

/**
 * Whether the + button offers to paste an image. iOS hands an image pasted into the message field to the
 * app (`modules/paste-image`); Android's keyboard does not, so there the image on the clipboard is taken
 * from the + button instead.
 */
export function pasteFromMenu(os: string = Platform.OS): boolean {
  return os === "android";
}

/** As the photo library hands a photo over, so a copied photo is no larger than the same one picked. */
export const PASTED_JPEG_QUALITY = 0.7;

/**
 * The image on the clipboard as JPEG, base64 without its `data:` prefix; null when it holds none.
 * Android breaks the base64 into lines, which the computer refuses: the line breaks are taken out.
 */
export async function clipboardImage(): Promise<string | null> {
  if (!(await Clipboard.hasImageAsync())) return null;
  const image = await Clipboard.getImageAsync({ format: "jpeg", jpegQuality: PASTED_JPEG_QUALITY });
  const data = image?.data.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  return data || null;
}
