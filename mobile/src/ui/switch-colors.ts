import { Platform } from "react-native";
import type { Palette } from "./theme";

/**
 * How a switch is coloured. An iPhone's knob sits inside its track, so it takes the page's colour on the accent.
 * Android's knob is wider than its track and would vanish into the page that way, so there the knob is the accent
 * and the track stays grey, as Android draws its own.
 */
export function switchColors(palette: Palette, on: boolean) {
  if (Platform.OS === "android") {
    const offTrack = palette.page === "#000000" ? palette.thumb : "#c6c6c6";
    return { trackColor: { false: offTrack, true: palette.faint }, thumbColor: on ? palette.accent : palette.muted };
  }
  return { trackColor: { false: palette.faint, true: palette.accent }, thumbColor: palette.page, ios_backgroundColor: palette.faint };
}
