import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, CircleAlert, ImageUp, Pencil, Plus, Trash2 } from "@/icons";
import { cn } from "@/lib/cn";
import { isMac } from "@/lib/platform";
import {
  BOT_AVATAR_SWATCHES,
  BOT_AVATARS,
  BotMascotAvatar,
  resolveBotAvatarBg,
  type BotAvatarId,
} from "./BotMascotAvatar";

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const ACCEPTED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const OUTPUT_SIZE = 256;

export const BOT_AVATAR_FILE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";

/** Decode and center-crop an uploaded/pasted image to a compact square data URL. */
export async function readAvatarImageFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/") && !ACCEPTED_TYPES.has(file.type)) {
    throw new Error("Choose a PNG, JPEG, WebP, or GIF image.");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error("Image is larger than 8 MB. Choose a smaller picture.");
  }
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read that image."));
    reader.onload = () => {
      if (typeof reader.result === "string" && reader.result.startsWith("data:image/")) {
        resolve(reader.result);
      } else {
        reject(new Error("Could not read that image."));
      }
    };
    reader.readAsDataURL(file);
  });

  // In non-canvas environments (e.g. jsdom unit tests), keep the validated data URL directly.
  if (typeof document === "undefined") return rawDataUrl;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode that image."));
      el.src = rawDataUrl;
    });
    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    if (!side) return rawDataUrl;
    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT_SIZE;
    canvas.height = OUTPUT_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return rawDataUrl;
    const sx = ((img.naturalWidth || img.width) - side) / 2;
    const sy = ((img.naturalHeight || img.height) - side) / 2;
    ctx.drawImage(img, sx, sy, side, side, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    return canvas.toDataURL("image/png");
  } catch {
    return rawDataUrl;
  }
}

function wrapIndex(index: number, count: number): number {
  return ((index % count) + count) % count;
}

function useAnchoredBelowPosition(
  open: boolean,
  triggerRef: React.RefObject<HTMLElement | null>,
  panelWidth: number,
) {
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const gap = 8;
      const pad = 12;
      const width = Math.min(panelWidth, vw - pad * 2);
      const left = Math.max(pad, Math.min(rect.left, vw - width - pad));
      const top = rect.bottom + gap;
      const maxHeight = Math.max(220, vh - top - pad);
      setPos({ top, left, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, triggerRef, panelWidth]);

  return pos;
}

export function BotPicturePopover({
  open,
  onOpenChange,
  avatarId,
  color,
  customImage,
  disabled = false,
  onAvatarChange,
  onColorChange,
  onCustomImageChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  avatarId: BotAvatarId;
  color: string | null;
  customImage: string | null;
  disabled?: boolean;
  onAvatarChange: (id: BotAvatarId) => void;
  onColorChange: (hex: string | null) => void;
  onCustomImageChange: (dataUrl: string | null) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const colorInputRef = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const pos = useAnchoredBelowPosition(open, triggerRef, 320);

  const currentIndex = Math.max(
    0,
    BOT_AVATARS.findIndex((item) => item.id === avatarId),
  );
  const prevSpec = BOT_AVATARS[wrapIndex(currentIndex - 1, BOT_AVATARS.length)]!;
  const currentSpec = BOT_AVATARS[currentIndex]!;
  const nextSpec = BOT_AVATARS[wrapIndex(currentIndex + 1, BOT_AVATARS.length)]!;

  const activeColor = (color ?? resolveBotAvatarBg(avatarId, null)).toLowerCase();
  const isCustomSwatch =
    !customImage &&
    Boolean(color) &&
    !BOT_AVATAR_SWATCHES.some((s) => s.hex.toLowerCase() === activeColor);

  const ingestFile = useCallback(
    async (file: File) => {
      setUploadError(null);
      try {
        const dataUrl = await readAvatarImageFile(file);
        onCustomImageChange(dataUrl);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : "Could not load image.");
      }
    },
    [onCustomImageChange],
  );

  // Support pasting an image with Ctrl+V / Cmd+V while the picture popover is open.
  useEffect(() => {
    if (!open || disabled) return;
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void ingestFile(file);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [open, disabled, ingestFile]);

  const handleDragOver = (event: DragEvent) => {
    if (disabled) return;
    event.preventDefault();
    if (!dropping) setDropping(true);
  };

  const handleDragLeave = (event: DragEvent) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDropping(false);
  };

  const handleDrop = (event: DragEvent) => {
    event.preventDefault();
    setDropping(false);
    if (disabled) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void ingestFile(file);
  };

  const stepMascot = (delta: number) => {
    setUploadError(null);
    if (customImage) {
      onCustomImageChange(null);
      if (delta === 0) return;
    }
    const next = BOT_AVATARS[wrapIndex(currentIndex + delta, BOT_AVATARS.length)]!;
    onAvatarChange(next.id);
  };

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            data-new-bot-popover="avatar"
            data-testid="new-bot-avatar-picker"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            style={
              pos
                ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight }
                : { top: 0, left: 0, visibility: "hidden" }
            }
            className={cn(
              "pointer-events-auto fixed z-(--z-menu) w-80 max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain rounded-xl border border-hairline-strong bg-popover p-3 shadow-elevated scrollbar-thin",
              dropping && "ring-2 ring-accent/70 ring-inset",
            )}
          >
            {/* Interactive Carousel */}
            <div
              role="group"
              aria-roledescription="carousel"
              aria-label="Bot picture"
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  stepMascot(-1);
                } else if (event.key === "ArrowRight") {
                  event.preventDefault();
                  stepMascot(1);
                } else if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) {
                  event.preventDefault();
                  onOpenChange(false);
                }
              }}
              className="relative grid h-32 grid-cols-[2rem_minmax(0,1fr)_2rem] items-center gap-1 outline-none"
            >
              <button
                type="button"
                aria-label="Previous picture"
                onClick={() => stepMascot(-1)}
                data-testid="new-bot-avatar-prev"
                className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <ChevronLeft className="size-4" />
              </button>

              <div className="relative flex h-full items-center justify-center overflow-hidden">
                {/* Previous dimmed neighbor */}
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={`Select ${prevSpec.label}`}
                  onClick={() => stepMascot(-1)}
                  className="absolute left-1.5 z-10 scale-90 opacity-40 transition-all hover:opacity-65"
                >
                  <BotMascotAvatar avatarId={prevSpec.id} color={color} size="lg" />
                </button>

                {/* Active large center face */}
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  aria-label={customImage ? "Use uploaded picture" : `Use ${currentSpec.label}`}
                  data-testid="new-bot-avatar-current"
                  className="group/face relative z-20 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <BotMascotAvatar
                    avatarId={currentSpec.id}
                    color={color}
                    customImage={customImage}
                    size="2xl"
                  />
                  {dropping ? (
                    <span className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/55 text-xs font-medium text-white">
                      Drop picture
                    </span>
                  ) : (
                    <span className="pointer-events-none absolute inset-0 hidden items-center justify-center rounded-xl bg-black/10 group-hover/face:flex">
                      <span className="inline-flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-0.5 text-xs font-medium text-white">
                        <Check className="size-3.5" />
                        Use
                      </span>
                    </span>
                  )}
                </button>

                {/* Next dimmed neighbor */}
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={`Select ${nextSpec.label}`}
                  onClick={() => stepMascot(1)}
                  className="absolute right-1.5 z-10 scale-90 opacity-40 transition-all hover:opacity-65"
                >
                  <BotMascotAvatar avatarId={nextSpec.id} color={color} size="lg" />
                </button>
              </div>

              <button
                type="button"
                aria-label="Next picture"
                onClick={() => stepMascot(1)}
                data-testid="new-bot-avatar-next"
                className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>

            <p className="mt-0.5 text-center text-2xs text-faint">
              {customImage
                ? "Custom photo"
                : `${currentSpec.label} · ${currentIndex + 1} of ${BOT_AVATARS.length}`}
            </p>

            {/* Quick mascot strip for direct selection */}
            <div className="mt-2.5 grid grid-cols-8 gap-1">
              {BOT_AVATARS.map((item) => {
                const picked = !customImage && item.id === avatarId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    aria-label={item.label}
                    aria-pressed={picked}
                    onClick={() => {
                      setUploadError(null);
                      onCustomImageChange(null);
                      onAvatarChange(item.id);
                    }}
                    data-testid={`new-bot-avatar-${item.id}`}
                    className={cn(
                      "flex items-center justify-center rounded-lg p-0.5 transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      picked ? "bg-selected ring-2 ring-accent/70" : "hover:bg-surface-hover",
                    )}
                  >
                    <BotMascotAvatar avatarId={item.id} color={color} size="sm" />
                  </button>
                );
              })}
            </div>

            {/* Background color swatches (for mascots) */}
            {!customImage && (
              <div
                role="group"
                aria-label="Background color"
                className="mt-3 flex flex-wrap items-center justify-center gap-1.5 border-t border-hairline pt-3"
              >
                {BOT_AVATAR_SWATCHES.map((swatch) => {
                  const selected = swatch.hex.toLowerCase() === activeColor;
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      title={swatch.label}
                      aria-label={swatch.label}
                      aria-pressed={selected}
                      style={{ backgroundColor: swatch.hex }}
                      onClick={() => onColorChange(swatch.hex)}
                      data-testid={`new-bot-color-${swatch.label.toLowerCase()}`}
                      className={cn(
                        "size-4 cursor-pointer rounded-full border border-black/15 outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring/50 dark:border-white/20",
                        selected && "ring-2 ring-foreground ring-offset-2 ring-offset-popover",
                      )}
                    />
                  );
                })}
                {isCustomSwatch && (
                  <span
                    aria-hidden
                    style={{ backgroundColor: activeColor }}
                    className="size-4 rounded-full border border-black/15 ring-2 ring-foreground ring-offset-2 ring-offset-popover dark:border-white/20"
                  />
                )}
                <button
                  type="button"
                  title="Custom color"
                  aria-label="Custom color"
                  onClick={() => colorInputRef.current?.click()}
                  data-testid="new-bot-color-custom"
                  className="inline-flex size-4 cursor-pointer items-center justify-center rounded-full border border-hairline-strong bg-well text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <Plus className="size-3" />
                </button>
                <input
                  ref={colorInputRef}
                  type="color"
                  aria-label="Pick custom background color"
                  value={activeColor.startsWith("#") && activeColor.length === 7 ? activeColor : "#b3dbf4"}
                  onChange={(event) => onColorChange(event.target.value.toLowerCase())}
                  className="sr-only"
                />
              </div>
            )}

            {/* Upload / Remove photo row */}
            <div className="mt-3 flex items-center justify-center gap-2 border-t border-hairline pt-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                title={`Paste an image with ${isMac ? "⌘V" : "Ctrl+V"} or drop here`}
                data-testid="new-bot-avatar-upload"
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-hairline-strong bg-well/60 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
              >
                <ImageUp className="size-3.5 text-muted-foreground" />
                <span>Upload</span>
              </button>
              {customImage && (
                <button
                  type="button"
                  onClick={() => {
                    setUploadError(null);
                    onCustomImageChange(null);
                  }}
                  data-testid="new-bot-avatar-remove-photo"
                  className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                >
                  <Trash2 className="size-3.5" />
                  <span>Use mascot</span>
                </button>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept={BOT_AVATAR_FILE_ACCEPT}
                data-testid="new-bot-avatar-file-input"
                className="hidden"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void ingestFile(file);
                }}
              />
            </div>

            {uploadError && (
              <p
                role="alert"
                data-testid="new-bot-avatar-error"
                className="mt-2 flex items-center gap-1.5 rounded-lg bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
              >
                <CircleAlert className="size-3.5 shrink-0" />
                <span>{uploadError}</span>
              </p>
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-new-bot-trigger
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => onOpenChange(!open)}
        aria-label="Choose bot avatar"
        aria-expanded={open}
        className={cn(
          "group relative rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default",
          dropping && "ring-2 ring-accent/70",
        )}
        data-testid="new-bot-avatar-trigger"
      >
        <BotMascotAvatar
          avatarId={avatarId}
          color={color}
          customImage={customImage}
          size="xl"
          className="transition-[filter] group-hover:brightness-95"
        />
        {dropping && (
          <span className="absolute inset-0 flex items-center justify-center rounded-2xl bg-black/55 text-2xs font-medium text-white">
            Drop
          </span>
        )}
        <span className="absolute -bottom-1.5 -right-1.5 grid size-7 place-items-center rounded-full border border-hairline-strong bg-background text-muted-foreground shadow-sm transition-colors group-hover:bg-card group-hover:text-foreground">
          <Pencil className="size-3.5" />
        </span>
      </button>
      {popover}
    </div>
  );
}
