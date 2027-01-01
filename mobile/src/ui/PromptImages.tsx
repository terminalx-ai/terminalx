import { typography } from "@mobile/ui/typography";
import { createContext, useContext, useEffect, useState } from "react";
import { Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { ImageIcon } from "lucide-react-native";
import { mediaLinkPath } from "../data/media-path";
import { useTheme } from "./theme";

type Loaded = { uri: string } | { error: string };
/** Where a conversation's prompt images come from: `scope` names the conversation, `load` asks its Mac for one. */
export interface PromptImageSource { scope: string; load(url: string): Promise<Loaded> }
export const PromptImageContext = createContext<PromptImageSource | null>(null);

// An image is asked for once a conversation, however often its row is drawn; only the latest few are held.
const HELD = 24;
const loaded = new Map<string, Promise<Loaded>>();
function releasePromptFile(pending: Promise<Loaded> | undefined) {
  if (!pending) return;
  void pending.then((result) => {
    if (!("uri" in result) || !result.uri.startsWith("file:")) return;
    return import("expo-file-system").then((fsMod) => {
      const FileCtor = (fsMod as { File?: new (uri: string) => { exists?: boolean; delete?: () => void } }).File;
      if (!FileCtor) return;
      const file = new FileCtor(result.uri);
      if (file.exists) file.delete?.();
    });
  }).catch(() => { /* The OS also purges cache files. */ });
}
const hold = (key: string, pending: Promise<Loaded>) => {
  loaded.delete(key);
  loaded.set(key, pending);
  while (loaded.size > HELD) {
    const oldestKey = loaded.keys().next().value!;
    const oldest = loaded.get(oldestKey);
    loaded.delete(oldestKey);
    releasePromptFile(oldest);
  }
};
// Drawn as it is: an image that comes as data, or over TLS. Any other address, a plain `http:` one
// included, is the computer's to hand over, so the phone never fetches an image in the clear.
const direct = (url: string) => /^(data:|https:)/.test(url);

/** The images sent with a message, as thumbnails in its bubble; one opens to fill the screen. */
export function PromptImages({ images }: { images: { url: string; name?: string }[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const single = images.length === 1;
  return <View style={styles.grid}>
    {images.map((image, index) => <Thumbnail key={`${image.url}:${index}`} image={image} size={single ? 200 : 112} onOpen={setOpen} />)}
    <Modal visible={!!open} transparent statusBarTranslucent animationType="fade" onRequestClose={() => setOpen(null)}>
      <Pressable accessibilityLabel="Close image" style={styles.viewer} onPress={() => setOpen(null)}>
        {open ? <Image source={{ uri: open }} resizeMode="contain" style={styles.full} /> : null}
      </Pressable>
    </Modal>
  </View>;
}

function Thumbnail({ image, size, onOpen }: { image: { url: string; name?: string }; size: number; onOpen(uri: string): void }) {
  const { palette } = useTheme();
  const source = useContext(PromptImageContext);
  const [state, setState] = useState<Loaded | null>(() => direct(image.url) ? { uri: image.url } : null);
  useEffect(() => {
    if (direct(image.url) || !source) return;
    let active = true;
    const key = `${source.scope}\n${image.url}`;
    let pending = loaded.get(key);
    // Looked at again, an image is among the latest held.
    if (pending) hold(key, pending);
    if (!pending) {
      pending = source.load(/^file:/i.test(image.url) ? mediaLinkPath(image.url) ?? image.url : image.url).catch((cause: unknown) => ({ error: cause instanceof Error ? cause.message : String(cause) }));
      hold(key, pending);
      // A refusal is not kept: the next look asks again.
      void pending.then((result) => { if ("error" in result) loaded.delete(key); });
    }
    void pending.then((result) => { if (active) setState(result); });
    return () => { active = false; };
  }, [image.url, source]);
  const name = image.name || "Image";
  if (state && "uri" in state) return <Pressable accessibilityRole="imagebutton" accessibilityLabel={`Open ${name}`} onPress={() => onOpen(state.uri)}>
    <Image source={{ uri: state.uri }} accessibilityLabel={name} style={[styles.thumb, { width: size, height: size, backgroundColor: palette.raised }]} />
  </Pressable>;
  // Not loaded yet, or not to be had here: say what it is.
  return <View accessibilityLabel={state && "error" in state ? `${name}: ${state.error}` : name} style={[styles.thumb, styles.placeholder, { width: size, height: size, backgroundColor: palette.raised }]}>
    <ImageIcon size={20} color={palette.faint} />
    <Text numberOfLines={2} style={[styles.name, { color: palette.faint }]}>{state && "error" in state ? state.error : name}</Text>
  </View>;
}

const styles = StyleSheet.create({
  grid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6 },
  thumb: { borderRadius: 14 },
  placeholder: { alignItems: "center", justifyContent: "center", gap: 6, padding: 10 },
  name: { ...typography.support, textAlign: "center" },
  viewer: { flex: 1, backgroundColor: "rgba(0,0,0,0.92)", justifyContent: "center" },
  full: { width: "100%", height: "85%" },
});
