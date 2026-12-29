import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { nativeMedia } from "../../../modules/tx-media";
import { useTheme } from "../theme";

/** The cache is owned by the loader; only a small inline document needs a temporary native file. */
export async function localDocument(uri: string, name: string): Promise<{ uri: string; release: () => void }> {
  if (uri.startsWith("file:")) return { uri, release: () => undefined };
  if (!/^data:[^,]*;base64,/.test(uri)) throw new Error("Download this file before opening or sharing it.");
  const { File, Paths } = await import("expo-file-system");
  const { randomUUID } = await import("expo-crypto");
  const file = new File(Paths.cache, `document-${randomUUID()}-${name.replace(/[^A-Za-z0-9._-]/g, "_") || "file"}`);
  try { await file.write(uri.slice(uri.indexOf(",") + 1), { encoding: "base64" }); }
  catch (error) { if (file.exists) file.delete(); throw error; }
  return { uri: file.uri, release: () => { try { if (file.exists) file.delete(); } catch { /* The OS also evicts cache files. */ } } };
}

export default function NativeDocumentActions({ uri, mediaType, name, autoOpen = true }: {
  uri: string; mediaType: string; name: string; autoOpen?: boolean;
}) {
  const { palette } = useTheme();
  const [local, setLocal] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    let release: (() => void) | undefined;
    setLocal(null); setMessage(null);
    void localDocument(uri, name).then(async (file) => {
      release = file.release;
      if (!active) { release(); return; }
      setLocal(file.uri);
      const native = nativeMedia();
      if (!native) { setMessage("Native previews require an updated TerminalX app build."); return; }
      if (autoOpen && !await native.preview(file.uri, mediaType) && active) {
        setMessage("No preview is available for this format. Use Share or save to open it elsewhere.");
      }
    }).catch((error) => { if (active) setMessage(error instanceof Error ? error.message : "Could not open this file. Try again."); });
    return () => { active = false; release?.(); };
  }, [uri, name, mediaType, autoOpen]);
  const perform = async (share: boolean) => {
    if (!local) return;
    try {
      const native = nativeMedia();
      if (!native) throw new Error("Native previews require an updated TerminalX app build.");
      if (share) await native.share(local, mediaType);
      else if (!await native.preview(local, mediaType)) throw new Error("No preview is available for this format. Use Share or save to open it elsewhere.");
      else setMessage(null);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not open this file. Try again."); }
  };
  return <View style={{ gap: 12 }}>
    {!local && !message ? <ActivityIndicator accessibilityLabel="Preparing native preview" /> : null}
    {message ? <Text style={{ color: palette.muted }}>{message}</Text> : null}
    <Pressable disabled={!local} accessibilityRole="button" accessibilityLabel={`Open ${name}`} onPress={() => void perform(false)}>
      <Text style={{ color: palette.accent }}>Open preview</Text>
    </Pressable>
    <Pressable testID="document-share-button" disabled={!local} accessibilityRole="button" accessibilityLabel={`Share or save ${name}`} onPress={() => void perform(true)}>
      <Text style={{ color: palette.accent }}>Share or save</Text>
    </Pressable>
  </View>;
}
