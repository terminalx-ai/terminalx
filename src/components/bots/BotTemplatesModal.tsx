import { useEffect, useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  Check,
  Compass,
  Plus,
  Search,
  Shield,
  Sparkles,
  Wrench,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import type { BotAccess, BotRoleTemplate } from "@/types/bots";
import { BotMascotAvatar, defaultAvatarForRole } from "./BotMascotAvatar";
import { accessLabel, wakeLabel } from "./botLabels";

type TemplateCategory = "lead" | "build" | "guard" | "other";

const CATEGORY_META: readonly {
  id: TemplateCategory;
  label: string;
  roles: readonly string[];
}[] = [
  { id: "lead", label: "Lead", roles: ["cto", "chief-of-staff"] },
  {
    id: "build",
    label: "Build",
    roles: ["ux-designer", "qa-engineer", "release-manager", "docs-writer"],
  },
  { id: "guard", label: "Guard", roles: ["security-auditor", "watcher"] },
  { id: "other", label: "Other", roles: [] },
];

function categoryForRole(roleId: string): TemplateCategory {
  for (const cat of CATEGORY_META) {
    if (cat.roles.includes(roleId)) return cat.id;
  }
  return "other";
}

function CategoryIcon({ category, className }: { category: TemplateCategory; className?: string }) {
  if (category === "lead") return <Compass className={className} />;
  if (category === "build") return <Wrench className={className} />;
  if (category === "guard") return <Shield className={className} />;
  return <Sparkles className={className} />;
}

function recommendedAccessFor(template: BotRoleTemplate): BotAccess {
  if (template.recommendedAccess) return template.recommendedAccess;
  if (template.id === "security-auditor" || template.id === "watcher") return "readReport";
  return "full";
}

export function BotTemplatesModal({
  open,
  templates,
  selectedId,
  onClose,
  onUseTemplate,
  onBlankBot,
}: {
  open: boolean;
  templates: readonly BotRoleTemplate[];
  selectedId?: string | null;
  onClose: () => void;
  onUseTemplate: (template: BotRoleTemplate) => void;
  onBlankBot: () => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<TemplateCategory | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(selectedId ?? null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCategory(null);
    setPickedId(selectedId ?? templates[0]?.id ?? null);
    const id = window.setTimeout(() => searchRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, selectedId, templates]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = templates.filter((tpl) => {
      if (category && categoryForRole(tpl.id) !== category) return false;
      if (!q) return true;
      const hay = [
        tpl.title,
        tpl.description,
        tpl.id,
        ...tpl.skills,
        ...tpl.duties.map((d) => `${d.title} ${d.description}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });

    return CATEGORY_META.map((cat) => ({
      category: cat.id,
      label: cat.label,
      templates: matched.filter((tpl) => categoryForRole(tpl.id) === cat.id),
    })).filter((g) => g.templates.length > 0);
  }, [templates, query, category]);

  const flat = useMemo(() => groups.flatMap((g) => g.templates), [groups]);
  const current = flat.find((tpl) => tpl.id === pickedId) ?? flat[0] ?? null;

  const availableCategories = useMemo(() => {
    const present = new Set(templates.map((tpl) => categoryForRole(tpl.id)));
    return CATEGORY_META.filter((cat) => present.has(cat.id));
  }, [templates]);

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
      if (flat.length === 0) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const idx = current ? flat.findIndex((tpl) => tpl.id === current.id) : -1;
        const nextIdx =
          event.key === "ArrowDown"
            ? Math.min(flat.length - 1, idx + 1)
            : Math.max(0, idx - 1);
        const next = flat[nextIdx];
        if (next) setPickedId(next.id);
      } else if (event.key === "Enter" && current) {
        const active = document.activeElement;
        if (active && active.tagName === "BUTTON" && active !== searchRef.current) return;
        event.preventDefault();
        onUseTemplate(current);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, query, flat, current, onClose, onUseTemplate]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="bot-templates-modal"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-templates-modal-title"
        className="grid h-[min(680px,calc(100dvh-2rem))] w-[min(920px,calc(100vw-2rem))] grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-2xl border border-hairline-strong bg-background shadow-elevated"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
          <h2 id="bot-templates-modal-title" className="text-sm font-semibold text-foreground">
            Bot templates
          </h2>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onBlankBot}
              data-testid="bot-templates-blank"
            >
              <Plus className="size-3.5" />
              Blank bot
            </Button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close templates"
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
              data-testid="bot-templates-close"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        {/* Body: List + Detail split */}
        <div className="flex min-h-0 flex-col sm:flex-row">
          {/* Left column: Search + Category pills + Grouped list */}
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex flex-col gap-2.5 border-b border-hairline px-5 py-3">
              <label className="flex h-9 items-center gap-2 rounded-lg border border-hairline-strong bg-well px-3 text-xs focus-within:border-ring/60">
                <Search className="size-3.5 shrink-0 text-faint" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search templates…"
                  aria-label="Search templates"
                  spellCheck={false}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                  data-testid="bot-templates-search"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="Clear search"
                    className="text-faint hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </label>

              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by category">
                <button
                  type="button"
                  onClick={() => setCategory(null)}
                  aria-pressed={category === null}
                  className={cn(
                    "inline-flex h-6 items-center rounded-full px-2.5 text-2xs font-medium transition-colors",
                    category === null
                      ? "bg-selected text-foreground ring-1 ring-inset ring-hairline-strong"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  All
                </button>
                {availableCategories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setCategory((cur) => (cur === cat.id ? null : cat.id))}
                    aria-pressed={category === cat.id}
                    className={cn(
                      "inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-2xs font-medium transition-colors",
                      category === cat.id
                        ? "bg-selected text-foreground ring-1 ring-inset ring-hairline-strong"
                        : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                    data-testid={`bot-templates-cat-${cat.id}`}
                  >
                    <CategoryIcon category={cat.id} className="size-3" />
                    <span>{cat.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 scrollbar-thin">
              {flat.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
                  <p className="text-sm font-medium text-foreground">No templates match</p>
                  <p className="text-xs text-muted-foreground">
                    Try another search term or start from a blank bot.
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <Button variant="outline" size="xs" onClick={() => { setQuery(""); setCategory(null); }}>
                      Clear filters
                    </Button>
                    <Button variant="secondary" size="xs" onClick={onBlankBot}>
                      Blank bot
                    </Button>
                  </div>
                </div>
              ) : (
                <div role="listbox" aria-label="Bot templates" className="flex flex-col gap-3">
                  {groups.map((group) => (
                    <section key={group.category} role="group" aria-label={group.label}>
                      <h3 className="flex items-center gap-1.5 px-2.5 py-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                        <CategoryIcon category={group.category} className="size-3" />
                        <span>{group.label}</span>
                      </h3>
                      <div className="flex flex-col gap-0.5">
                        {group.templates.map((tpl) => {
                          const active = current?.id === tpl.id;
                          return (
                            <button
                              key={tpl.id}
                              type="button"
                              role="option"
                              aria-selected={active}
                              onClick={() => setPickedId(tpl.id)}
                              onDoubleClick={() => onUseTemplate(tpl)}
                              className={cn(
                                "flex w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors",
                                active ? "bg-selected" : "hover:bg-surface-hover",
                              )}
                              data-testid={`bot-template-row-${tpl.id}`}
                            >
                              <BotMascotAvatar
                                avatarId={defaultAvatarForRole(tpl.id)}
                                size="sm"
                                className="mt-0.5"
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium text-foreground">
                                  {tpl.title}
                                </span>
                                <span className="mt-0.5 block line-clamp-2 text-xs leading-snug text-muted-foreground">
                                  {tpl.description}
                                </span>
                              </span>
                              {active && <Check className="mt-1 size-4 shrink-0 text-foreground" />}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Right detail column */}
          {current && (
            <aside
              className="flex w-full shrink-0 flex-col border-t border-hairline bg-card/35 sm:w-[340px] sm:border-l sm:border-t-0"
              data-testid="bot-template-detail"
            >
              <div className="min-h-0 flex-1 overflow-y-auto p-5 scrollbar-thin">
                <div className="flex items-start gap-3.5">
                  <BotMascotAvatar avatarId={defaultAvatarForRole(current.id)} size="lg" />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-base font-semibold text-foreground">{current.title}</h3>
                    <span className="mt-1 inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2 py-0.5 text-2xs text-muted-foreground">
                      <Shield className="size-3" />
                      {accessLabel(recommendedAccessFor(current))}
                    </span>
                  </div>
                </div>

                <p className="mt-3.5 text-xs leading-relaxed text-muted-foreground">
                  {current.description}
                </p>

                {current.duties.length > 0 && (
                  <div className="mt-5">
                    <h4 className="mb-2 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                      Built-in duties ({current.duties.length})
                    </h4>
                    <ul className="flex flex-col gap-2">
                      {current.duties.map((duty) => (
                        <li
                          key={duty.id}
                          className="rounded-xl border border-hairline bg-background/60 px-3 py-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-medium text-foreground">
                              {duty.title}
                            </span>
                            <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-faint">
                              <CalendarClock className="size-3" />
                              {wakeLabel(duty.wake)}
                            </span>
                          </div>
                          <p className="mt-0.5 text-2xs leading-snug text-muted-foreground">
                            {duty.description}
                          </p>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-2xs text-faint">
                      Duties start switched off so you can review and enable them when ready.
                    </p>
                  </div>
                )}

                {current.skills.length > 0 && (
                  <div className="mt-5">
                    <h4 className="mb-2 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                      Skills
                    </h4>
                    <div className="flex flex-wrap gap-1.5">
                      {current.skills.map((skill) => (
                        <span
                          key={skill}
                          className="rounded-full border border-hairline bg-well px-2.5 py-0.5 text-2xs text-foreground/85"
                        >
                          {skill}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="border-t border-hairline p-4">
                <Button
                  type="button"
                  size="sm"
                  className="w-full bg-foreground text-background hover:bg-foreground/90"
                  onClick={() => onUseTemplate(current)}
                  data-testid="bot-template-use"
                >
                  Use {current.title}
                </Button>
              </div>
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
