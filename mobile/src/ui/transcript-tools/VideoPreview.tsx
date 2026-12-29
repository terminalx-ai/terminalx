import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text } from "react-native";
import { useEvent } from "expo";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { useVideoPlayer, VideoView } from "expo-video";
import type { MediaStream } from "../../data/media-stream";

/** Native players read the loopback range cache while the paired connection fills it. */
export default function VideoPreview({ uri, mediaType, stream }: {
  uri: string;
  mediaType: string;
  stream?: Pick<MediaStream, "uri" | "fileUri">;
}) {
  const playing = useRef({ uri, stream });
  // Retain the active source only when this exact download completes. A cache hit
  // mounted later starts from the file, and another selection uses its incoming source.
  if (!(stream && playing.current.stream === stream && uri === stream.fileUri && playing.current.uri === stream.uri)) {
    playing.current = { uri, stream };
  }
  const source = playing.current.uri;
  if (source.startsWith("data:")) return <InlineVideo key={source} uri={source} mediaType={mediaType} />;
  return <Player source={source} />;
}

function InlineVideo({ uri, mediaType }: { uri: string; mediaType: string }) {
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    setError(false);
    setSource(null);
    const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const extensions: Record<string, string> = { "video/quicktime": "mov", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/wav": "wav", "audio/ogg": "ogg", "audio/flac": "flac", "audio/aiff": "aiff", "audio/x-caf": "caf" };
    const ext = extensions[mime] ?? "mp4";
    const file = new File(Paths.cache, `preview-${randomUUID()}.${ext}`);
    let active = true;
    const write = file.write(uri.slice(uri.indexOf(",") + 1), { encoding: "base64" });
    void write.then(() => { if (active) setSource(file.uri); }, () => { if (active) setError(true); });
    return () => {
      active = false;
      const remove = () => { if (file.exists) file.delete(); };
      void write.then(remove, remove).catch(() => { /* The OS also purges cache files. */ });
    };
  }, [uri, mediaType]);
  if (error) return <Text style={styles.message}>Could not save this media for playback.</Text>;
  return source ? <Player source={source} /> : <ActivityIndicator color="white" />;
}

function Player({ source }: { source: string }) {
  const [attempt, setAttempt] = useState(0);
  return <PlayingVideo key={`${source}:${attempt}`} source={source} retry={() => setAttempt((value) => value + 1)} />;
}

function PlayingVideo({ source, retry }: { source: string; retry: () => void }) {
  const player = useVideoPlayer(source, (video) => video.play());
  const { status } = useEvent(player, "statusChange", { status: player.status });
  if (status === "error") return <>
    <Text style={styles.message}>Playback stopped or this format is not supported. Retry, or share the completed file to another player.</Text>
    <Pressable accessibilityRole="button" accessibilityLabel="Retry playback" onPress={retry}><Text style={styles.message}>Retry playback</Text></Pressable>
  </>;
  return <>
    {status === "loading" ? <ActivityIndicator color="white" accessibilityLabel="Buffering media" /> : null}
    <VideoView player={player} nativeControls contentFit="contain" style={styles.video} />
  </>;
}

const styles = StyleSheet.create({
  video: { flex: 1, width: "100%" },
  message: { color: "white", textAlign: "center" },
});
