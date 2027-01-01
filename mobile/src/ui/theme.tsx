import AsyncStorage from "@react-native-async-storage/async-storage";
import { createContext, useContext, useEffect, useMemo, useState, type PropsWithChildren } from "react";
import { useColorScheme } from "react-native";

export { typography } from "./typography";

export type ThemeName = "Den" | "Slate" | "Moss" | "Ember";
export interface Palette {
  /** Pure black or pure white, as is `card`: a card is only its hairline. */
  page: string;
  card: string;
  /** The ground of what holds together without a line around it, such as a tile: a tone a step off the page (`tx-quiet`). */
  quiet: string;
  /** The fill of a control: it says "this can be pressed". */
  raised: string;
  /** A control that is picked, or under the thumb. */
  selected: string;
  /** The picked part of a segmented control, on its fill. */
  thumb: string;
  ink: string;
  muted: string;
  faint: string;
  /** The one solid button of a screen, and what is picked. Never a state. */
  accent: string;
  accentInk: string;
  success: string;
  warning: string;
  /** The Mac's blue, for an agent at work. */
  info: string;
  danger: string;
  /** A link in text. */
  link: string;
  border: string;
  terminal: string;
}

const DARK_SEMANTIC = { success: "#62d991", warning: "#f2b95a", info: "#7db0ff", danger: "#ff7a7a", link: "#7db0ff" };
// Darker in light mode, so a state's word still reads on white and on a pressed control.
const LIGHT_SEMANTIC = { success: "#14532d", warning: "#78350f", info: "#1e40af", danger: "#991b1b", link: "#1d4ed8" };

/*
 * The desktop's material (docs/DESIGN.md): a surface is pure black or pure white, whatever the theme. What can be
 * pressed has a fill (`raised`; `selected` once picked or pressed), what is framed has a hairline, and colour says a
 * state. A theme only decides the ink of the one solid button; Den's is the text's own.
 */
const NIGHT = { page: "#000000", card: "#000000", quiet: "#121212", raised: "#1a1a1a", selected: "#2a2a2a", thumb: "#3d3d3d", ink: "#ffffff", muted: "#ababab", faint: "#8c8c8c", border: "#ffffff26", terminal: "#000000", ...DARK_SEMANTIC };
const DAY = { page: "#ffffff", card: "#ffffff", quiet: "#f6f6f6", raised: "#f0f0f0", selected: "#e2e2e2", thumb: "#ffffff", ink: "#0a0a0a", muted: "#565656", faint: "#707070", border: "#0000001f", terminal: "#000000", ...LIGHT_SEMANTIC };

const dark: Record<ThemeName, Palette> = {
  Den: { ...NIGHT, accent: "#ffffff", accentInk: "#000000" },
  Slate: { ...NIGHT, accent: "#7db0ff", accentInk: "#00132e" },
  Moss: { ...NIGHT, accent: "#7bd3a0", accentInk: "#04210f" },
  Ember: { ...NIGHT, accent: "#f0907e", accentInk: "#2a0d08" },
};

const light: Record<ThemeName, Palette> = {
  Den: { ...DAY, accent: "#0a0a0a", accentInk: "#ffffff" },
  Slate: { ...DAY, accent: "#2459a8", accentInk: "#ffffff" },
  Moss: { ...DAY, accent: "#1f6b3d", accentInk: "#ffffff" },
  Ember: dark.Ember,
};

export const THEMES: readonly ThemeName[] = ["Den", "Slate", "Moss", "Ember"];

/** A theme's colours in the phone's current appearance: Settings draws each theme with its own (#987). */
export function themePalette(name: ThemeName, scheme: string | null | undefined): Palette {
  return (scheme === "light" ? light : dark)[name];
}

const ThemeContext = createContext<{ name: ThemeName; palette: Palette; setName(name: ThemeName): void } | null>(null);
const THEME_KEY = "terminalx:theme";

export function ThemeProvider({ children }: PropsWithChildren) {
  const scheme = useColorScheme();
  const [name, setNameState] = useState<ThemeName>("Den");
  useEffect(() => { void AsyncStorage.getItem(THEME_KEY).then((value) => { if (value && value in dark) setNameState(value as ThemeName); }); }, []);
  const setName = (next: ThemeName) => { setNameState(next); void AsyncStorage.setItem(THEME_KEY, next); };
  const value = useMemo(() => ({ name, palette: themePalette(name, scheme), setName }), [name, scheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used inside ThemeProvider");
  return value;
}

