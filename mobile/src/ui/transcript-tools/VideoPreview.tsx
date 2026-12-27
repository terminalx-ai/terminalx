import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text } from "react-native";
import { useEvent } from "expo";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { useVideoPlayer, VideoView } from "expo-video";

/** Native players need a seekable local file. Keep the copy private and only while open. */
export default function VideoPreview({ uri, mediaType }: { uri: string; mediaType: string }) {
  const isDataUri = uri.startsWith("data:");
  const [source, setSource] = useState<string | null>(() => (isDataUri ? null : uri));
  const [error, setError] = useState(false);
  useEffect(() => {
    setError(false);
    if (!isDataUri) {
      setSource(uri);
      return;
    }
    setSource(null);
    const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const ext = mime === "video/quicktime" ? "mov" : mime === "video/webm" ? "webm" : "mp4";
    const file = new File(Paths.cache, `preview-${randomUUID()}.${ext}`);
    let active = true;
    const write = file.write(uri.slice(uri.indexOf(",") + 1), { encoding: "base64" });
    void write.then(() => { if (active) setSource(file.uri); }, () => { if (active) setError(true); });
    return () => {
      active = false;
      const remove = () => { if (file.exists) file.delete(); };
      void write.then(remove, remove).catch(() => { /* The OS also purges cache files. */ });
    };
  }, [uri, mediaType, isDataUri]);
  if (error) return <Text style={styles.message}>Could not save this video for playback.</Text>;
  return source ? <Player source={source} /> : <ActivityIndicator color="white" />;
}

function Player({ source }: { source: string }) {
  const player = useVideoPlayer(source, (video) => video.play());
  const { status } = useEvent(player, "statusChange", { status: player.status });
  if (status === "error") return <Text style={styles.message}>This device couldn’t play the video. Try an H.264 MP4.</Text>;
  return <VideoView player={player} nativeControls contentFit="contain" style={styles.video} />;
}

const styles = StyleSheet.create({
  video: { flex: 1, width: "100%" },
  message: { color: "white", textAlign: "center" },
});
