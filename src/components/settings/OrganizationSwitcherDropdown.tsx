import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Building2, Check, ChevronDown, Plus, Search, X } from "@/icons";
import { OrgMark } from "@/components/layout/OrgMark";
import type { OrganizationSummary } from "@/lib/api";
import { cn } from "@/lib/cn";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { organizationName } from "@/lib/organizationVisibility";

const ROLE_LABEL: Record<string, string> = { owner: "Owner", admin: "Admin", member: "Member" };
const FILTER_THRESHOLD = 5;

export interface OrganizationSwitcherDropdownProps {
  memberships: readonly OrganizationSummary[];
  selectedOrganization: OrganizationSummary | undefined;
  pendingInvites: number;
  canCreate: boolean;
  onSelectOrganization: (organizationId: string | null) => void;
  onCreateOrganization: () => void;
}

type DropdownEntry =
  | { kind: "all"; id: "__all__"; label: string }
  | { kind: "org"; id: string; org: OrganizationSummary; label: string; roleLabel: string };

function InviteCountPill({ count, className }: { count: number; className?: string }) {
  if (!count) return null;
  return (
    <span className={cn("tx-status-pill tx-pill-error shrink-0 text-2xs tabular-nums", className)}>
      {count} invite{count === 1 ? "" : "s"}
    </span>
  );
}

/**
 * Compact searchable dropdown for switching between "All organizations" and
 * individual organization pages inside Settings → Organizations.
 */
export function OrganizationSwitcherDropdown({
  memberships,
  selectedOrganization,
  pendingInvites,
  canCreate,
  onSelectOrganization,
  onCreateOrganization,
}: OrganizationSwitcherDropdownProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const listboxId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const showFilter = memberships.length > FILTER_THRESHOLD;

  const entries = useMemo<DropdownEntry[]>(() => {
    const needle = filter.trim().toLowerCase();
    const orgEntries: DropdownEntry[] = memberships
      .map((org) => ({
        kind: "org" as const,
        id: org.id,
        org,
        label: organizationName(org),
        roleLabel: ROLE_LABEL[org.role] ?? org.role,
      }))
      .filter((entry) => !needle || entry.label.toLowerCase().includes(needle) || entry.roleLabel.toLowerCase().includes(needle));

    const includeAll = !needle || "all organizations".includes(needle);
    return includeAll
      ? [{ kind: "all", id: "__all__", label: "All organizations" }, ...orgEntries]
      : orgEntries;
  }, [memberships, filter]);

  useEffect(() => {
    if (!open) {
      setFilter("");
      return;
    }
    const selectedIdx = entries.findIndex((entry) =>
      entry.kind === "all" ? !selectedOrganization : entry.id === selectedOrganization?.id,
    );
    setHighlightedIndex(selectedIdx >= 0 ? selectedIdx : 0);
  }, [open, selectedOrganization?.id]);

  useEffect(() => {
    if (!open) return;
    setHighlightedIndex((current) => (entries.length === 0 ? 0 : Math.min(current, entries.length - 1)));
  }, [open, entries.length]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      if (showFilter) {
        searchInputRef.current?.focus();
      } else {
        const target =
          listRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]') ??
          listRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
        target?.focus();
        target?.scrollIntoView?.({ block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, showFilter]);

  useEffect(() => {
    if (!open || entries.length === 0) return;
    const option = listRef.current?.querySelector<HTMLButtonElement>(`[data-org-option-index="${highlightedIndex}"]`);
    option?.scrollIntoView?.({ block: "nearest" });
  }, [open, highlightedIndex, entries.length]);

  const selectEntry = (entry: DropdownEntry) => {
    onSelectOrganization(entry.kind === "all" ? null : entry.id);
    setOpen(false);
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (entries.length > 0) {
        const next = (highlightedIndex + 1) % entries.length;
        setHighlightedIndex(next);
        if (!showFilter) listRef.current?.querySelector<HTMLButtonElement>(`[data-org-option-index="${next}"]`)?.focus();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (entries.length > 0) {
        const next = (highlightedIndex - 1 + entries.length) % entries.length;
        setHighlightedIndex(next);
        if (!showFilter) listRef.current?.querySelector<HTMLButtonElement>(`[data-org-option-index="${next}"]`)?.focus();
      }
    } else if (event.key === "Home") {
      event.preventDefault();
      setHighlightedIndex(0);
      if (!showFilter) listRef.current?.querySelector<HTMLButtonElement>('[data-org-option-index="0"]')?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      if (entries.length > 0) {
        const last = entries.length - 1;
        setHighlightedIndex(last);
        if (!showFilter) listRef.current?.querySelector<HTMLButtonElement>(`[data-org-option-index="${last}"]`)?.focus();
      }
    } else if (event.key === "Enter") {
      if (showFilter && entries[highlightedIndex]) {
        event.preventDefault();
        selectEntry(entries[highlightedIndex]);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (filter) {
        setFilter("");
      } else {
        setOpen(false);
      }
    }
  };

  const selectedName = selectedOrganization ? organizationName(selectedOrganization) : null;
  const selectedRole = selectedOrganization ? (ROLE_LABEL[selectedOrganization.role] ?? selectedOrganization.role) : null;
  const orgEntriesStartIndex = entries[0]?.kind === "all" ? 1 : 0;
  const hasOrgEntries = entries.length > orgEntriesStartIndex;

  return (
    <div
      role="group"
      aria-label="Organization switcher"
      data-testid="organization-switcher"
      className="flex flex-wrap items-center justify-between gap-2"
    >
      <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label="Select organization"
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-controls={open ? listboxId : undefined}
            data-testid="organization-switcher-trigger"
            data-organization={selectedOrganization?.id ?? "all"}
            data-state={open ? "open" : "closed"}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setOpen(true);
              }
            }}
            className={cn(
              "inline-flex h-9 min-w-[14rem] max-w-full flex-1 items-center gap-2 rounded-lg border px-3 text-left text-xs font-medium text-foreground outline-none transition-colors select-none sm:max-w-[22rem]",
              "focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/30",
              open
                ? "border-ring/50 bg-selected"
                : "border-hairline bg-well hover:border-hairline-strong hover:bg-surface-hover",
            )}
          >
            {selectedOrganization && selectedName ? (
              <>
                <OrgMark name={selectedName} avatarUrl={selectedOrganization.avatarUrl} />
                <span className="min-w-0 flex-1 truncate">{selectedName}</span>
                <span className="shrink-0 rounded-full bg-surface-subtle px-1.5 py-0.5 text-2xs font-normal leading-none text-faint">
                  {selectedRole}
                </span>
              </>
            ) : (
              <>
                <Building2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">All organizations</span>
                {memberships.length > 0 && (
                  <span
                    aria-hidden
                    className="shrink-0 rounded-full bg-surface-subtle px-1.5 py-0.5 text-2xs font-medium leading-none tabular-nums text-faint"
                  >
                    {memberships.length}
                  </span>
                )}
                <InviteCountPill count={pendingInvites} />
              </>
            )}
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-faint transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-180",
              )}
            />
          </button>
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            align="start"
            sideOffset={6}
            collisionPadding={12}
            onCloseAutoFocus={returnFocusAfterKeyboardOnly}
            className="z-(--z-menu) min-w-[max(var(--radix-popover-trigger-width),17.5rem)] max-w-[min(24rem,var(--radix-popover-content-available-width))] overflow-hidden rounded-card border border-hairline-strong bg-popover p-1.5 text-popover-foreground shadow-elevated motion-safe:data-[state=open]:animate-menu-in"
          >
            {showFilter && (
              <div className="mb-1.5 flex items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 py-1 focus-within:border-ring/50">
                <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
                <input
                  ref={searchInputRef}
                  type="text"
                  aria-label="Filter organizations"
                  placeholder="Filter organizations..."
                  value={filter}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setFilter(event.target.value);
                    setHighlightedIndex(0);
                  }}
                  onKeyDown={handleListKeyDown}
                  className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                />
                {filter && (
                  <button
                    type="button"
                    aria-label="Clear organization filter"
                    onClick={() => {
                      setFilter("");
                      searchInputRef.current?.focus();
                    }}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-faint hover:bg-surface-hover hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                )}
              </div>
            )}

            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-label="Organizations"
              onKeyDown={handleListKeyDown}
              className="max-h-[min(17.5rem,var(--radix-popover-content-available-height))] overflow-x-hidden overflow-y-auto scrollbar-thin"
            >
              {entries.length === 0 ? (
                <div className="px-2.5 py-4 text-center text-xs text-muted-foreground">
                  No organizations match “{filter.trim()}”
                </div>
              ) : (
                entries.map((entry, index) => {
                  const isSelected = entry.kind === "all" ? !selectedOrganization : entry.id === selectedOrganization?.id;
                  const isHighlighted = highlightedIndex === index;
                  const showOrgsHeader = entry.kind === "org" && index === orgEntriesStartIndex && hasOrgEntries;

                  return (
                    <div key={entry.id}>
                      {showOrgsHeader && (
                        <>
                          {orgEntriesStartIndex > 0 && <div role="separator" className="mx-1 my-1 h-px bg-hairline" />}
                          <div className="px-2.5 py-1 text-2xs font-medium uppercase tracking-wide text-faint">
                            Organizations
                          </div>
                        </>
                      )}
                      <button
                        type="button"
                        role="option"
                        data-org-option-index={index}
                        aria-selected={isSelected}
                        title={entry.label}
                        onMouseEnter={() => setHighlightedIndex(index)}
                        onClick={() => selectEntry(entry)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            selectEntry(entry);
                          }
                        }}
                        className={cn(
                          "relative flex w-full cursor-default select-none items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-8 text-left text-xs text-foreground outline-none transition-colors",
                          isHighlighted ? "bg-veil-strong" : "hover:bg-veil-strong",
                          "focus-visible:bg-veil-strong",
                          isSelected && "font-medium",
                        )}
                      >
                        {entry.kind === "all" ? (
                          <>
                            <Building2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                            <InviteCountPill count={pendingInvites} />
                          </>
                        ) : (
                          <>
                            <OrgMark name={entry.label} avatarUrl={entry.org.avatarUrl} />
                            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                            <span className="shrink-0 text-2xs font-normal text-faint">{entry.roleLabel}</span>
                          </>
                        )}
                        {isSelected && (
                          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
                            <Check aria-hidden className="size-3.5 text-foreground" />
                          </span>
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {canCreate && (
              <div className="mt-1 border-t border-hairline pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onCreateOrganization();
                  }}
                  className="flex w-full cursor-default select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:bg-veil-strong focus-visible:text-foreground"
                >
                  <Plus aria-hidden className="size-3.5 shrink-0" />
                  <span>Create organization</span>
                </button>
              </div>
            )}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>

      {canCreate && (
        <button
          type="button"
          onClick={onCreateOrganization}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-dashed border-hairline-strong px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Plus aria-hidden className="size-3.5 shrink-0" />
          <span>Create organization</span>
        </button>
      )}
    </div>
  );
}
