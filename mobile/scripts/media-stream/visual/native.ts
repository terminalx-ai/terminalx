// This browser-only fixture exercises the production controls, not OS preview presentation.
export function requireOptionalNativeModule() {
  return { preview: async (_uri: string, mime: string) => mime === "application/pdf", share: async () => {} };
}
export default { getItem: async () => null, setItem: async () => {} };

export const Paths = { cache: "file:///cache" };
export const randomUUID = () => crypto.randomUUID();
export class File { constructor() { throw new Error("This visual fixture accepts already-downloaded file URIs only."); } }
