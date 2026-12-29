import { requireOptionalNativeModule } from "expo";

export interface NativeMedia {
  create(size: number, mime: string, extension: string): Promise<{ id: string; uri: string; fileUri: string }>;
  write(id: string, offset: number, base64: string): Promise<void>;
  complete(id: string): Promise<void>;
  close(id: string, remove: boolean): Promise<void>;
  preview(uri: string, mime: string): Promise<boolean>;
  share(uri: string, mime: string): Promise<void>;
  addListener(event: "range", listener: (event: { id: string; offset: number }) => void): { remove(): void };
}

export function nativeMedia(): NativeMedia | null {
  try { return requireOptionalNativeModule<NativeMedia>("TxMedia"); } catch { return null; }
}
