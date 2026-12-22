import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BadgeCheck, Plus, Search, Shield, Sparkles, X } from "@/icons";
import { cn } from "@/lib/cn";
import type { BotRoleTemplate } from "@/types/bots";
import { BotMascotAvatar, defaultAvatarForRole } from "./BotMascotAvatar";
import { accessLabel, roleDuties, wakeLabel } from "./botLabels";
import { wakeIcon } from "./FirstBot";
import { groupRoles } from "./HireBot";

export function BotTemplatesModal({
  open,
  templates,
  selectedRoleId,
  onSelectTemplate,
  onBlankBot,
  onClose,
}: {
  open: boolean;
  templates: readonly BotRoleTemplate[];
  selectedRoleId?: string | null;
  onSelectTemplate: (template: BotRoleTemplate) => void;
  onBlankBot: (initialPurpose?: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(selectedRoleId ?? null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCategory(null);
    setPickedId(selectedRoleId ?? templates[0]?.id ?? null);
    const id = window.setTimeout(() => searchRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, selectedRoleId, templates]);

  const allGroups = useMemo(() => groupRoles([...templates]), [templates]);
  const categories = useMemo(() => allGroups.map((g) => g.label), [allGroups]);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allGroups
      .filter((group) => !category || group.label === category)
      .map((group) => ({
        label: group.label,
        templates: q
          ? group.templates.filter((tpl) => {
              const haystack = [
                tpl.title,
                tpl.description,
                tpl.id,
                group.label,
                ...tpl.skills,
                ...tpl.duties.map((d) => `${d.title} ${d.description}`),
              ]
                .join(" ")
                .toLowerCase();
              return haystack.includes(q);
            })
          : group.templates,
      }))
      .filter((group) => group.templates.length > 0);
  }, [allGroups, category, query]);

  const flatVisible = useMemo(
    () => filteredGroups.flatMap((group) => group.templates),
    [filteredGroups],
  );

  const selected =
    flatVisible.find((tpl) => tpl.id === pickedId) ?? flatVisible[0] ?? null;

  const selectedCategory = useMemo(() => {
    if (!selected) return null;
    return allGroups.find((g) => g.templates.some((t) => t.id === selected.id))?.label ?? "Role";
  }, [allGroups, selected]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (query) {
          setQuery("");
          searchRef.current?.focus();
        } else {
          onClose();
        }
        return;
      }
      if (event.key === "/" && document.activeElement !== searchRef.current) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (!selected || flatVisible.length === 0) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const idx = flatVisible.findIndex((t) => t.id === selected.id);
        const nextIdx = Math.max(
          0,
          Math.min(flatVisible.length - 1, idx + (event.key === "ArrowDown" ? 1 : -1)),
        );
        const next = flatVisible[nextIdx];
        if (next) setPickedId(next.id);
      } else if (event.key === "Enter" && document.activeElement === searchRef.current) {
        event.preventDefault();
        onSelectTemplate(selected);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, query, selected, flatVisible, onClose, onSelectTemplate]);

  if (!open || typeof document === "undefined") return null;

  const selectedDuties = selected ? roleDuties(selected.role) : [];
  const restrictedAccess =
    selected?.recommendedAccess && selected.recommendedAccess !== "full"
      ? selected.recommendedAccess
      : null;

  return createPortal(
    <div
      className="pointer-events-auto fixed inset-0 z-(--z-menu) flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="bot-templates-modal-backdrop"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-templates-modal-title"
        data-testid="bot-templates-modal"
        className="flex h-[min(680px,calc(100dvh-2rem))] w-[min(920px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-hairline-strong bg-background shadow-elevated"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
          <h2 id="bot-templates-modal-title" className="text-sm font-semibold text-foreground">
            Bot templates
          </h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onBlankBot()}
              data-testid="bot-templates-blank"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline-strong bg-well/60 px-3 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
            >
              <Plus className="size-3.5" />
              <span>Blank bot</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close templates"
              data-testid="bot-templates-close"
              className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        {/* Split Body */}
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Left column: search, category pills, grouped list */}
          <div className="flex min-h-0 flex-1 flex-col border-b border-hairline md:border-r md:border-b-0">
            <div className="shrink-0 space-y-2.5 border-b border-hairline px-4 py-3">
              <label className="flex h-9 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
                <Search className="size-3.5 shrink-0 text-faint" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search templates…"
                  aria-label="Search templates"
                  spellCheck={false}
                  data-testid="bot-templates-search"
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => {
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                    className="rounded p-0.5 text-faint hover:bg-surface-hover hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </label>

              {categories.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Template categories">
                  <button
                    type="button"
                    onClick={() => setCategory(null)}
                    aria-pressed={category === null}
                    data-testid="bot-templates-cat-all"
                    className={cn(
                      "rounded-full px-2.5 py-1 text-2xs font-medium transition-colors",
                      category === null
                        ? "bg-foreground text-background"
                        : "bg-well text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    All
                  </button>
                  {categories.map((cat) => {
                    const active = category === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setCategory(active ? null : cat)}
                        aria-pressed={active}
                        data-testid={`bot-templates-cat-${cat.toLowerCase()}`}
                        className={cn(
                          "rounded-full px-2.5 py-1 text-2xs font-medium transition-colors",
                          active
                            ? "bg-foreground text-background"
                            : "bg-well text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                        )}
                      >
                        {cat}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 scrollbar-thin" role="listbox" aria-label="Bot templates">
              {flatVisible.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-10 text-center">
                  <p className="text-xs font-medium text-foreground">No templates match “{query}”</p>
                  <p className="text-2xs text-muted-foreground">
                    Clear your search or start a custom bot from scratch.
                  </p>
                  <div className="mt-1 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setQuery("");
                        setCategory(null);
                      }}
                      className="rounded-lg border border-hairline-strong px-2.5 py-1 text-xs text-foreground hover:bg-surface-hover"
                    >
                      Clear search
                    </button>
                    <button
                      type="button"
                      onClick={() => onBlankBot(query.trim())}
                      className="rounded-lg bg-foreground px-2.5 py-1 text-xs font-medium text-background hover:bg-foreground/90"
                    >
                      Start blank bot
                    </button>
                  </div>
                </div>
              ) : (
                filteredGroups.map((group) => (
                  <section key={group.label} className="mb-3 last:mb-0">
                    <h3 className="px-2 py-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                      {group.label}
                    </h3>
                    <div className="flex flex-col gap-0.5">
                      {group.templates.map((tpl) => {
                        const active = selected?.id === tpl.id;
                        const restricted =
                          tpl.recommendedAccess && tpl.recommendedAccess !== "full"
                            ? tpl.recommendedAccess
                            : null;
                        return (
                          <button
                            key={tpl.id}
                            type="button"
                            role="option"
                            aria-selected={active}
                            onClick={() => setPickedId(tpl.id)}
                            onDoubleClick={() => onSelectTemplate(tpl)}
                            data-testid={`bot-template-row-${tpl.id}`}
                            className={cn(
                              "flex w-full items-start gap-3 rounded-xl px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                              active ? "bg-selected" : "hover:bg-surface-hover",
                            )}
                          >
                            <BotMascotAvatar
                              avatarId={defaultAvatarForRole(tpl.id)}
                              size="md"
                              className="mt-0.5"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate text-sm font-medium text-foreground">
                                  {tpl.title}
                                </span>
                                {restricted && (
                                  <span className="shrink-0 rounded-full border border-hairline bg-well px-1.5 py-px text-2xs text-muted-foreground">
                                    {restricted === "readReport" ? "Read & report" : accessLabel(restricted)}
                                  </span>
                                )}
                              </span>
                              <span className="mt-0.5 block line-clamp-2 text-xs text-muted-foreground">
                                {tpl.description}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ))
              )}
            </div>
          </div>

          {/* Right column: detail preview */}
          {selected && (
            <aside
              aria-label={`About ${selected.title}`}
              data-testid="bot-template-detail"
              className="flex min-h-0 w-full flex-col md:w-[370px] md:shrink-0"
            >
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 scrollbar-thin">
                <div className="flex items-center gap-3.5">
                  <BotMascotAvatar
                    avatarId={defaultAvatarForRole(selected.id)}
                    size="lg"
                  />
                  <div className="min-w-0">
                    <h3 className="truncate text-base font-semibold text-foreground">
                      {selected.title}
                    </h3>
                    <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{selectedCategory}</span>
                      <span aria-hidden>·</span>
                      <span className="inline-flex items-center gap-1">
                        <span>by TerminalX</span>
                        <BadgeCheck className="size-3.5 shrink-0 text-info" aria-label="Official TerminalX template" />
                      </span>
                    </p>
                  </div>
                </div>

                <p className="text-sm leading-relaxed text-foreground/90">{selected.description}</p>

                {restrictedAccess && (
                  <div className="flex items-start gap-2 rounded-xl border border-hairline bg-well/60 px-3 py-2.5 text-xs text-muted-foreground">
                    <Shield className="mt-0.5 size-3.5 shrink-0 text-info" />
                    <span>
                      Starts with <strong className="font-medium text-foreground">{accessLabel(restrictedAccess)}</strong> access by default.
                    </span>
                  </div>
                )}

                {selectedDuties.length > 0 && (
                  <section>
                    <h4 className="mb-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                      What it does
                    </h4>
                    <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-muted-foreground marker:text-faint">
                      {selectedDuties.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </section>
                )}

                {selected.duties.length > 0 && (
                  <section>
                    <h4 className="mb-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                      Duties it comes with
                    </h4>
                    <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-card/40">
                      {selected.duties.map((duty) => {
                        const Icon = wakeIcon(duty.wake);
                        return (
                          <li key={duty.id} className="flex items-start gap-2.5 px-3 py-2">
                            <Icon className="mt-0.5 size-3.5 shrink-0 text-faint" />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-medium text-foreground">{duty.title}</p>
                              <p className="text-2xs text-muted-foreground">{wakeLabel(duty.wake)}</p>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}

                {selected.skills.length > 0 && (
                  <section>
                    <h4 className="mb-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                      Skills
                    </h4>
                    <div className="flex flex-wrap gap-1.5">
                      {selected.skills.map((skill) => (
                        <span
                          key={skill}
                          className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well/60 px-2 py-0.5 text-2xs text-muted-foreground"
                        >
                          <Sparkles className="size-3 text-faint" />
                          <span>{skill}</span>
                        </span>
                      ))}
                    </div>
                  </section>
                )}
              </div>

              <div className="shrink-0 border-t border-hairline p-4">
                <button
                  type="button"
                  onClick={() => onSelectTemplate(selected)}
                  data-testid="bot-template-use"
                  className="inline-flex h-9 w-full items-center justify-center rounded-lg bg-foreground px-4 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
                >
                  Use template…
                </button>
              </div>
            </aside>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
