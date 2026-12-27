import { Component, useEffect, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useEvent } from "expo";
import { useVideoPlayer, VideoView } from "expo-video";

export interface VideoThumbnailProps {
  uri: string;
  mediaType?: string;
}

class VideoThumbnailBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function VideoThumbnailPlayer({ source }: { source: string }) {
  const player = useVideoPlayer(source, (video) => {
    video.muted = true;
    video.loop = false;
    try { video.pause(); } catch { /* ignore */ }
    try { video.currentTime = 0.1; } catch { /* ignore */ }
  });
  const { status } = useEvent(player, "statusChange", { status: player.status });

  useEffect(() => {
    if (status === "readyToPlay") {
      try {
        player.muted = true;
        player.pause();
        if (typeof player.currentTime === "number" && player.currentTime < 0.05) {
          player.currentTime = 0.1;
        }
      } catch {
        // Keep the initial frame when the player rejects seeking on very short clips.
      }
    }
  }, [player, status]);

  if (status === "error") return null;
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <VideoView
        player={player}
        nativeControls={false}
        contentFit="cover"
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}

/**
 * Renders a paused, muted video frame (`0.1s`) behind a video card's play overlay.
 * Only attempts native frame decoding for seekable local/network URIs; `data:` URIs
 * and unsupported environments gracefully fall back to the parent's styled card.
 */
export default function VideoThumbnail({ uri }: VideoThumbnailProps) {
  if (!uri || uri.startsWith("data:")) return null;
  return (
    <VideoThumbnailBoundary>
      <VideoThumbnailPlayer source={uri} />
    </VideoThumbnailBoundary>
  );
}
