import * as Haptics from "expo-haptics";

/** The light tap that says a press did what it was for: something was copied, an answer arrived. Nothing where the phone has none. */
export function lightTap(): void {
  if (typeof Haptics.impactAsync === "function" && Haptics.ImpactFeedbackStyle) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
}
