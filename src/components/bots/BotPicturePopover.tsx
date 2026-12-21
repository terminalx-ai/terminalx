import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  LayoutGrid,
  Pencil,
  Plus,
  RotateCcw,
  Upload,
} from "@/icons";
import { cn } from "@/lib/cn";
import { isMac } from "@/lib/platform";
import {
  BOT_AVATARS,
  BOT_AVATAR_COLORS,
  BotMascotAvatar,
  avatarTintColor,
  readAvatarImageFile,
  type BotAvatarChoice,
} from "./BotMascotAvatar";

export function BotPicturePopover({
  value,
  open,
  disabled = false,
  onOpenChange,
  onChange,
}: {
  value: BotAvatarChoice;
  open: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (next: BotAvatarChoice) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const colorRef = useRef<HTMLInputElement>(null);
  const [showGrid, setShowGrid] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const count = BOT_AVATARS.length;
  const currentIndex = Math.max(
    0,
    BOT_AVATARS.findIndex((item) => item.id === value.avatarId),
  );
  const prevSpec = BOT_AVATARS[(currentIndex - 1 + count) % count]!;
  const currentSpec = BOT_AVATARS[currentIndex]!;
  const nextSpec = BOT_AVATARS[(currentIndex + 1) % count]!;

  const currentColor = avatarTintColor(value);
  const isCustomColor = Boolean(
    value.bgColor &&
      !BOT_AVATAR_COLORS.some(
        (swatch) => swatch.hex.toLowerCase() === value.bgColor?.toLowerCase(),
      ),
  );

  const stepMascot = (delta: number) => {
    const next = BOT_AVATARS[(currentIndex + delta + count) % count]!;
    setUploadError(null);
    onChange({ ...value, avatarId: next.id, customImage: null });
  };

  const handleFile = async (file: File) => {
    setUploadError(null);
    try {
      const dataUrl = await readAvatarImageFile(file);
      onChange({ ...value, customImage: dataUrl });
    } catch (cause) {
      setUploadError(cause instanceof Error ? cause.message : "Could not read image.");
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void handleFile(file);
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void handleFile(file);
  };

  return (
    <div
      className="relative shrink-0"
      onDragOver={(event) => {
        if (disabled) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <button
        type="button"
        data-new-bot-trigger
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        aria-label="Choose bot avatar"
        aria-expanded={open}
        className={cn(
          "group relative rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default",
          dragging && "ring-2 ring-accent ring-offset-2 ring-offset-background",
        )}
        data-testid="new-bot-avatar-trigger"
      >
        <BotMascotAvatar
          avatarId={value.avatarId}
          bgColor={value.bgColor}
          customImage={value.customImage}
          size="xl"
          className="transition-[filter] group-hover:brightness-95"
        />
        {dragging && (
          <span className="absolute inset-0 grid place-items-center rounded-2xl bg-black/50 text-2xs font-medium text-white">
            Drop image
          </span>
        )}
        <span className="absolute -bottom-1.5 -right-1.5 grid size-7 place-items-center rounded-full border border-hairline-strong bg-background text-muted-foreground shadow-sm transition-colors group-hover:bg-card group-hover:text-foreground">
          <Pencil className="size-3.5" />
        </span>
      </button>

      {open && (
        <div
          data-new-bot-popover
          className={cn(
            "absolute left-0 top-[calc(100%+10px)] z-40 w-[308px] rounded-xl border border-hairline-strong bg-popover p-3 shadow-elevated",
            dragging && "ring-2 ring-foreground/35",
          )}
          data-testid="new-bot-avatar-picker"
        >
          {/* Carousel header */}
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-2xs font-medium text-muted-foreground">
              {value.customImage
                ? "Custom image"
                : `${currentSpec.label} · ${currentIndex + 1} of ${count}`}
            </span>
            <button
              type="button"
              onClick={() => setShowGrid((cur) => !cur)}
              aria-pressed={showGrid}
              title={showGrid ? "Carousel view" : "Browse all mascots"}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium transition-colors",
                showGrid
                  ? "bg-selected text-foreground"
                  : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
              data-testid="new-bot-avatar-grid-toggle"
            >
              <LayoutGrid className="size-3" />
              <span>{showGrid ? "Carousel" : "All"}</span>
            </button>
          </div>

          {showGrid ? (
            <div className="grid grid-cols-4 gap-2 py-1" data-testid="new-bot-avatar-grid">
              {BOT_AVATARS.map((item) => {
                const picked = !value.customImage && item.id === value.avatarId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setUploadError(null);
                      onChange({ ...value, avatarId: item.id, customImage: null });
                    }}
                    title={item.label}
                    className={cn(
                      "flex flex-col items-center gap-1 rounded-xl p-1 outline-none transition-all focus-visible:ring-2 focus-visible:ring-ring/40",
                      picked ? "bg-selected ring-2 ring-accent/70" : "hover:bg-surface-hover",
                    )}
                    data-testid={`new-bot-avatar-${item.id}`}
                  >
                    <BotMascotAvatar avatarId={item.id} bgColor={value.bgColor} size="md" />
                  </button>
                );
              })}
            </div>
          ) : (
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
                } else if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpenChange(false);
                }
              }}
              className="grid grid-cols-[1.75rem_minmax(0,1fr)_1.75rem] items-center gap-1 py-1 outline-none"
            >
              <button
                type="button"
                aria-label="Previous picture"
                onClick={() => stepMascot(-1)}
                className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                data-testid="new-bot-avatar-prev"
              >
                <ChevronLeft className="size-4" />
              </button>

              <div className="flex items-center justify-center gap-2.5">
                <button
                  type="button"
                  aria-label={prevSpec.label}
                  onClick={() => stepMascot(-1)}
                  className="opacity-45 transition-opacity hover:opacity-75"
                  data-testid={`new-bot-avatar-${prevSpec.id}`}
                >
                  <BotMascotAvatar
                    avatarId={prevSpec.id}
                    bgColor={value.bgColor}
                    size="md"
                  />
                </button>

                <button
                  type="button"
                  aria-label={`Select ${value.customImage ? "custom image" : currentSpec.label}`}
                  onClick={() => onOpenChange(false)}
                  className="rounded-2xl ring-2 ring-foreground/20 transition-transform hover:scale-[1.02]"
                  data-testid={`new-bot-avatar-${currentSpec.id}`}
                >
                  <BotMascotAvatar
                    avatarId={value.avatarId}
                    bgColor={value.bgColor}
                    customImage={value.customImage}
                    size="xl"
                    className="size-24 rounded-2xl"
                  />
                </button>

                <button
                  type="button"
                  aria-label={nextSpec.label}
                  onClick={() => stepMascot(1)}
                  className="opacity-45 transition-opacity hover:opacity-75"
                  data-testid={`new-bot-avatar-${nextSpec.id}`}
                >
                  <BotMascotAvatar
                    avatarId={nextSpec.id}
                    bgColor={value.bgColor}
                    size="md"
                  />
                </button>
              </div>

              <button
                type="button"
                aria-label="Next picture"
                onClick={() => stepMascot(1)}
                className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                data-testid="new-bot-avatar-next"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>
          )}

          {/* Background color swatches (when showing a mascot) */}
          {!value.customImage && (
            <div
              role="group"
              aria-label="Background color"
              className="mt-3 flex flex-wrap items-center justify-center gap-1.5"
              data-testid="new-bot-avatar-colors"
            >
              {BOT_AVATAR_COLORS.map((swatch) => {
                const picked =
                  (value.bgColor ?? currentColor).toLowerCase() === swatch.hex.toLowerCase();
                return (
                  <button
                    key={swatch.hex}
                    type="button"
                    title={swatch.label}
                    aria-label={swatch.label}
                    aria-pressed={picked}
                    style={{ backgroundColor: swatch.hex }}
                    onClick={() =>
                      onChange({
                        ...value,
                        bgColor:
                          swatch.hex.toLowerCase() === currentSpec.bg.toLowerCase()
                            ? null
                            : swatch.hex,
                      })
                    }
                    className={cn(
                      "size-4 cursor-pointer rounded-full border border-black/15 outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring/50 dark:border-white/20",
                      picked && "ring-2 ring-foreground ring-offset-2 ring-offset-popover",
                    )}
                    data-testid={`new-bot-avatar-color-${swatch.label.toLowerCase()}`}
                  />
                );
              })}

              {isCustomColor && value.bgColor && (
                <span
                  aria-hidden
                  style={{ backgroundColor: value.bgColor }}
                  className="size-4 rounded-full border border-black/15 ring-2 ring-foreground ring-offset-2 ring-offset-popover dark:border-white/20"
                />
              )}

              <button
                type="button"
                title="Custom color"
                aria-label="Custom color"
                onClick={() => colorRef.current?.click()}
                className="flex size-4 cursor-pointer items-center justify-center rounded-full border border-hairline-strong bg-well text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <Plus className="size-3" />
              </button>
              <input
                ref={colorRef}
                type="color"
                aria-label="Pick custom background color"
                value={currentColor}
                onChange={(event) => onChange({ ...value, bgColor: event.target.value })}
                className="sr-only"
              />
            </div>
          )}

          {/* Upload / Reset footer */}
          <div className="mt-3 flex items-center justify-center gap-2 border-t border-hairline pt-2.5">
            <button
              type="button"
              title={`Paste an image with ${isMac ? "⌘V" : "Ctrl+V"} or drop one here`}
              onClick={() => fileRef.current?.click()}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-hairline-strong bg-well px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
              data-testid="new-bot-avatar-upload"
            >
              <Upload className="size-3.5 text-muted-foreground" />
              <span>Upload</span>
            </button>
            {value.customImage && (
              <button
                type="button"
                onClick={() => {
                  setUploadError(null);
                  onChange({ ...value, customImage: null });
                }}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                data-testid="new-bot-avatar-use-mascot"
              >
                <RotateCcw className="size-3.5" />
                <span>Use mascot</span>
              </button>
            )}
          </div>

          {uploadError && (
            <p
              role="alert"
              className="mt-2 flex items-center gap-1.5 text-2xs text-destructive"
              data-testid="new-bot-avatar-error"
            >
              <CircleAlert className="size-3.5 shrink-0" />
              <span>{uploadError}</span>
            </p>
          )}

          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={handleFileChange}
            className="hidden"
            data-testid="new-bot-avatar-file-input"
          />
        </div>
      )}
    </div>
  );
}
