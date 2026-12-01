/**
 * Bundled completion sounds, synthesised through WebAudio so there are no binary
 * audio assets to ship. Grouped to match Settings → General (design 09.04).
 */
export const COMPLETION_SOUND_IDS = [
  "none",
  "soft-chime",
  "two-tone",
  "glass-tap",
  "typewriter-bell",
  "shutter-click",
  "raccoon-chirp",
  "bubble-pop",
  "wood-block",
] as const;

export type CompletionSoundId = (typeof COMPLETION_SOUND_IDS)[number];

export interface CompletionSoundOption {
  id: Exclude<CompletionSoundId, "none">;
  label: string;
}

export interface CompletionSoundGroup {
  label: string;
  options: readonly CompletionSoundOption[];
}

export const COMPLETION_SOUND_GROUPS: readonly CompletionSoundGroup[] = [
  {
    label: "Soft",
    options: [
      { id: "soft-chime", label: "Soft chime" },
      { id: "two-tone", label: "Two-tone" },
      { id: "glass-tap", label: "Glass tap" },
    ],
  },
  {
    label: "Mechanical",
    options: [
      { id: "typewriter-bell", label: "Typewriter bell" },
      { id: "shutter-click", label: "Shutter click" },
    ],
  },
  {
    label: "Playful",
    options: [
      { id: "raccoon-chirp", label: "Raccoon chirp" },
      { id: "bubble-pop", label: "Bubble pop" },
      { id: "wood-block", label: "Wood block" },
    ],
  },
] as const;

export const DEFAULT_COMPLETION_SOUND: CompletionSoundId = "two-tone";

export function isCompletionSoundId(value: unknown): value is CompletionSoundId {
  return typeof value === "string" && (COMPLETION_SOUND_IDS as readonly string[]).includes(value);
}

/**
 * Effective completion sound for the current preferences.
 * Respects legacy `sounds: false` so turning sounds off before this setting existed stays silent.
 */
export function resolveCompletionSound(prefs: { sounds?: boolean; completionSound?: unknown }): CompletionSoundId {
  if (prefs.sounds === false) return "none";
  if (isCompletionSoundId(prefs.completionSound)) return prefs.completionSound;
  return DEFAULT_COMPLETION_SOUND;
}

export interface ToneNote {
  f: number;
  at: number;
  len: number;
  type?: OscillatorType;
  gain?: number;
}

/**
 * WebAudio tone recipes for each completion sound.
 * `"two-tone"` preserves the classic two-note completion chime.
 */
export function completionSoundNotes(id: CompletionSoundId): { notes: ToneNote[]; gain: number } | null {
  switch (id) {
    case "none":
      return null;
    case "soft-chime":
      return {
        gain: 0.05,
        notes: [
          { f: 783.99, at: 0, len: 0.24, type: "sine" },
          { f: 1174.66, at: 0.14, len: 0.34, type: "sine" },
        ],
      };
    case "two-tone":
      return {
        gain: 0.06,
        notes: [
          { f: 1046.5, at: 0, len: 0.18, type: "sine" },
          { f: 1318.5, at: 0.12, len: 0.28, type: "sine" },
        ],
      };
    case "glass-tap":
      return {
        gain: 0.055,
        notes: [
          { f: 1760, at: 0, len: 0.11, type: "sine" },
          { f: 2637, at: 0.01, len: 0.09, type: "triangle", gain: 0.025 },
        ],
      };
    case "typewriter-bell":
      return {
        gain: 0.065,
        notes: [
          { f: 2093, at: 0, len: 0.32, type: "triangle" },
          { f: 4186, at: 0, len: 0.18, type: "sine", gain: 0.03 },
        ],
      };
    case "shutter-click":
      return {
        gain: 0.07,
        notes: [
          { f: 1400, at: 0, len: 0.035, type: "square" },
          { f: 880, at: 0.055, len: 0.04, type: "triangle" },
        ],
      };
    case "raccoon-chirp":
      return {
        gain: 0.06,
        notes: [
          { f: 1180, at: 0, len: 0.08, type: "sine" },
          { f: 1560, at: 0.07, len: 0.09, type: "sine" },
          { f: 1920, at: 0.14, len: 0.12, type: "sine" },
        ],
      };
    case "bubble-pop":
      return {
        gain: 0.065,
        notes: [
          { f: 420, at: 0, len: 0.06, type: "sine" },
          { f: 960, at: 0.045, len: 0.09, type: "sine" },
        ],
      };
    case "wood-block":
      return {
        gain: 0.07,
        notes: [
          { f: 740, at: 0, len: 0.065, type: "triangle" },
          { f: 1110, at: 0.005, len: 0.045, type: "sine", gain: 0.03 },
        ],
      };
  }
}
