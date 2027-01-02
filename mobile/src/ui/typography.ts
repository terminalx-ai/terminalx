import type { TextStyle } from "react-native";

// Points on the system face. Leave scaling to Text so the user's Dynamic Type
// adjustment is applied once, including to the line height.
export const typography = {
  /** The one figure a page is about, and two of them side by side. */
  hero: { fontSize: 56, lineHeight: 60, fontWeight: "600", letterSpacing: -2.2 },
  figure: { fontSize: 44, lineHeight: 48, fontWeight: "600", letterSpacing: -1.7 },
  title: { fontSize: 24, lineHeight: 30, fontWeight: "600", letterSpacing: -0.48 },
  heading: { fontSize: 16, lineHeight: 22, fontWeight: "600", letterSpacing: -0.16 },
  body: { fontSize: 14, lineHeight: 20 },
  prose: { fontSize: 15, lineHeight: 24 },
  support: { fontSize: 12, lineHeight: 16 },
  code: { fontSize: 13, lineHeight: 20 },
  dense: { fontSize: 13, lineHeight: 18 },
} as const satisfies Record<string, TextStyle>;
