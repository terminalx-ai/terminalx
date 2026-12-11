/**
 * Safely applies a two-digit hex alpha suffix (e.g. `"24"`, `"55"`) to a
 * 6-digit `#rrggbb` palette token. Returns `undefined` for missing or
 * non-hex tokens (e.g. partial theme mocks in unit tests).
 */
export function paletteTint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color || !color.startsWith("#") || color.length !== 7) return undefined;
  return `${color}${alphaHex}`;
}
