import { Image, StyleSheet, Text, View } from "react-native";
import { PROJECT_HUES } from "@terminalx/portable/botFace";
import {
  Activity, BookOpen, Box, Braces, Bug, Check, Cloud, Code, Database, FileCode2,
  FlaskConical, Folder, FolderGit2, GitBranch, Globe, Hammer, Heart, Layers, Package,
  Play, Rocket, Server, Settings, Shield, Sparkles, Star, Terminal, Wrench, Zap,
  type LucideIcon,
} from "lucide-react-native";
import type { NewSessionProject } from "@mobile/data/host-api";
import { useTheme } from "@mobile/ui/theme";

const PROJECT_HUE_BY_ID = new Map(PROJECT_HUES.map((entry) => [entry.id, entry.css]));

/** Resolves a desktop project colour id (e.g. "amber", "slate") or hex value to a valid React Native colour string. */
export function resolveProjectTint(color: string | undefined, fallback: string): string {
  if (!color || color === "slate") return fallback;
  const hue = PROJECT_HUE_BY_ID.get(color);
  if (hue) return hue;
  return color.startsWith("#") ? color : fallback;
}

const REPOSITORY_ICONS: Record<string, LucideIcon> = {
  terminal: Terminal,
  play: Play,
  rocket: Rocket,
  flask: FlaskConical,
  check: Check,
  bug: Bug,
  hammer: Hammer,
  wrench: Wrench,
  globe: Globe,
  server: Server,
  database: Database,
  cloud: Cloud,
  folder: Folder,
  "git-branch": GitBranch,
  code: Code,
  "file-code": FileCode2,
  braces: Braces,
  package: Package,
  box: Box,
  layers: Layers,
  book: BookOpen,
  shield: Shield,
  activity: Activity,
  settings: Settings,
  zap: Zap,
  sparkles: Sparkles,
  star: Star,
  heart: Heart,
};

/** Renders a project's chosen logo, icon, emoji, GitHub avatar, or default glyph. */
export function ProjectGlyph({ project, size = 20 }: { project: NewSessionProject; size?: number }) {
  const { palette } = useTheme();
  const tint = resolveProjectTint(project.color, palette.muted);

  if (project.logoDataUrl && project.logoDataUrl.startsWith("data:image/")) {
    return (
      <View style={[styles.frame, { width: size, height: size }]}>
        <Image
          source={{ uri: project.logoDataUrl }}
          accessibilityLabel={`${project.name} icon`}
          accessibilityIgnoresInvertColors
          style={[styles.image, { width: size, height: size }]}
        />
      </View>
    );
  }

  if (project.icon) {
    if (project.icon.kind === "emoji") {
      return (
        <View style={[styles.frame, { width: size, height: size }]}>
          <Text style={[styles.emoji, { fontSize: Math.max(12, size - 3), lineHeight: size }]}>
            {project.icon.value}
          </Text>
        </View>
      );
    }
    if (project.icon.kind === "github") {
      const uri = `https://github.com/${encodeURIComponent(project.icon.owner)}.png?size=64`;
      return (
        <View style={[styles.frame, { width: size, height: size }]}>
          <Image
            source={{ uri }}
            accessibilityLabel={`${project.icon.owner} avatar`}
            accessibilityIgnoresInvertColors
            style={[styles.image, { width: size, height: size }]}
          />
        </View>
      );
    }
    const Icon = REPOSITORY_ICONS[project.icon.id] ?? (project.git ? FolderGit2 : Folder);
    return (
      <View style={[styles.frame, { width: size, height: size }]}>
        <Icon size={size - 2} color={tint} />
      </View>
    );
  }

  const DefaultIcon = project.git ? FolderGit2 : Folder;
  return (
    <View style={[styles.frame, { width: size, height: size }]}>
      <DefaultIcon size={size - 2} color={tint} />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  image: { borderRadius: 4 },
  emoji: { textAlign: "center" },
});
