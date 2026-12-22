import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { closestCenter, pointerWithin, DndContext, DragOverlay, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors, type CollisionDetection, type KeyboardCoordinateGetter } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, ChevronDown, Check, EllipsisVertical, Folder, FolderPlus, GripVertical, Pencil, Plus, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { RowActions, actionRow, yieldsToRowActions } from "./RowActions";
import { SIDEBAR_MENU_PLACEMENT } from "./sidebarMenu";
import { SectionNameInput } from "./CloudSectionNameInput";
import { WorkspaceRows, CloudProjectGroup } from "./cloud/CloudProjectRows";
import { WorkspaceFollowingSection } from "./WorkspaceFollowingSection";
import { cn } from "@/lib/cn";
import { useAccount } from "@/lib/account";
import { useCloudDashboard } from "@/lib/cloudDashboard";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { useReducedMotion } from "@/lib/reducedMotion";
import { CLOUD_SECTION_SORTS, createCloudSection, createCloudSectionForWorkspace, deleteCloudSection, holdMenuFocus, isBuiltInSection, isCloudSectionDraft, keepFocusForNameField, moveCloudSection, moveWorkspaceToSection, MY_WORKSPACES, renameCloudSection, sectionWorkspaceIds, SHARED_WORKSPACES, sortSectionWorkspaces, takeRenameRequest, useCloudSidebarSections, updateCloudSection, workspaceBuiltIn } from "@/lib/cloudSidebarSections";
import type { CloudSidebarSection } from "@/lib/prefs";
import type { CloudProject, CloudWorkspaceNode } from "@/types/target";
import type { LifecycleRequest } from "@/components/cloud/WorkspaceActions";
import { useSidebarFilter } from "@/lib/sidebarFilter";

type Lifecycle = (request: LifecycleRequest) => void;
const ICONS = ["📁", "🚀", "⭐", "🔧", "📦", "🌱", "🎯", "💼"];

/** Include empty and collapsed section zones in keyboard navigation. */
const sectionCoordinates: KeyboardCoordinateGetter = (event, { currentCoordinates, context }) => {
  if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.code)) return;
  event.preventDefault();
  const down = event.code === "ArrowDown" || event.code === "ArrowRight";
  const candidates = context.droppableContainers.getEnabled().filter((entry) => String(entry.id).startsWith("zone:")).map((entry) => ({ entry, rect: context.droppableRects.get(entry.id) })).filter((row) => row.rect);
  const current = context.over?.data.current?.section ?? context.active?.data.current?.section;
  const index = candidates.findIndex(({ entry }) => entry.data.current?.section === current);
  const next = candidates[index + (down ? 1 : -1)];
  if (!next?.rect || !context.collisionRect) return;
  return { x: currentCoordinates.x + next.rect.left + next.rect.width / 2 - context.collisionRect.left - context.collisionRect.width / 2, y: currentCoordinates.y + next.rect.top + next.rect.height / 2 - context.collisionRect.top - context.collisionRect.height / 2 };
};

const sectionCollision: CollisionDetection = (args) => {
  const zones = { ...args, droppableContainers: args.droppableContainers.filter((entry) => String(entry.id).startsWith("zone:")) };
  return args.pointerCoordinates ? pointerWithin(zones) : closestCenter(zones);
};

/** This DnD scope changes personal layout only, never membership or ownership. */
export function CloudWorkspaceSections({ orgId, projects, sections, filtered, onLifecycle }: { orgId: string; projects: CloudProject[]; sections: CloudSidebarSection[]; filtered: boolean; onLifecycle: Lifecycle }) {
  const catalog = useCloudCatalog();
  const dashboard = useCloudDashboard();
  const filter = useSidebarFilter();
  const reduced = useReducedMotion();
  const { status } = useAccount();
  const [draggingName, setDraggingName] = useState<string | null>(null);
  const scope = `${status.context?.account ?? status.identity?.email ?? ""}:${orgId}`;
  const viewer = catalog.orgs[orgId]?.source === "live" && !catalog.orgs[orgId]?.error ? catalog.viewerUserId : undefined;
  const personal = sections.filter((section) => !isBuiltInSection(section.id));
  const assigned = new Set<string>();
  const nodes = projects.flatMap((project) => project.workspaces).filter((node) => node.item.workspace.you?.role !== "none");
  const groups = personal.map((section) => {
    const ids = sectionWorkspaceIds(section, projects);
    const rows = nodes.filter((node) => ids.includes(node.item.workspace.id) && !assigned.has(node.key));
    rows.forEach((node) => assigned.add(node.key));
    return { section, rows };
  });
  const builtins = [MY_WORKSPACES, SHARED_WORKSPACES].map((id) => {
    const rows = nodes.filter((node) => workspaceBuiltIn(node, viewer) === id);
    // Counts describe real ownership, even for a workspace arranged in a personal section.
    return { section: { ...(sections.find((section) => section.id === id) ?? { id, projects: [] }), name: id === MY_WORKSPACES ? "My workspaces" : "Shared with me" }, rows: rows.filter((node) => !assigned.has(node.key)), count: viewer ? rows.length : null };
  });
  const sharedGroup = builtins.find((group) => group.section.id === SHARED_WORKSPACES);
  // Match Local PC's clean Project -> Sessions hierarchy when there are no custom sections or shared workspaces.
  const useFlatProjects = personal.length === 0 && (sharedGroup?.rows.length ?? 0) === 0 && !draggingName;
  const classified = new Set(useFlatProjects ? [] : [...assigned, ...builtins.flatMap((group) => group.rows.map((node) => node.key))]);
  const fallback = projects.map((project) => ({ ...project, workspaces: project.workspaces.filter((node) => !classified.has(node.key) && node.item.workspace.you?.role !== "none") })).filter((project) => project.workspaces.length || !projects.find((original) => original.key === project.key)?.workspaces.length);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sectionCoordinates }));
  const move = (workspaceId: string, target: string) => {
    const node = nodes.find((node) => node.item.workspace.id === workspaceId);
    if (!node || (isBuiltInSection(target) && workspaceBuiltIn(node, viewer) !== target)) return;
    moveWorkspaceToSection(orgId, workspaceId, isBuiltInSection(target) ? null : target, projects);
  };
  const show = (node: CloudWorkspaceNode) => !filtered || filter.showsWorkspace(node.key) || dashboard.some((session) => session.orgId === orgId && session.workspaceId === node.item.workspace.id && filter.shows(session.id));
  const renderGroup = ({ section, rows, count }: { section: CloudSidebarSection; rows: CloudWorkspaceNode[]; count?: number | null }) => {
    const builtIn = isBuiltInSection(section.id);
    if (builtIn && count === null) return null;
    const visible = sortSectionWorkspaces(rows.filter(show), section.sort);
    if (filtered && !visible.length && !isCloudSectionDraft(orgId, section.id)) return null;
    // Keep the cloud sidebar clean like Local PC: hide empty "Shared with me" unless dragging a workspace.
    if (section.id === SHARED_WORKSPACES && visible.length === 0 && !draggingName) return null;
    const projectKeyFor = (workspaceId: string) =>
      projects.find((project) => project.workspaces.some((node) => node.item.workspace.id === workspaceId))?.key;
    return <WorkspaceSection key={`${scope}:${section.id}`} orgId={orgId} section={section} count={count === undefined ? rows.length : count} filtered={filtered}>
      <SortableContext items={visible.map((node) => node.key)} strategy={verticalListSortingStrategy}>
        {visible.map((node) => <WorkspaceEntry key={node.key} node={node} projectKey={projectKeyFor(node.item.workspace.id)} section={section.id} onLifecycle={onLifecycle}>
          <DropdownMenuSub><DropdownMenuSubTrigger><FolderPlus />Move to section</DropdownMenuSubTrigger><DropdownMenuSubContent className="w-[14rem]">
            {!viewer && (
              <DropdownMenuItem
                role="menuitemradio"
                aria-checked={builtIn}
                disabled={builtIn}
                onSelect={() => moveWorkspaceToSection(orgId, node.item.workspace.id, null, projects)}
              >
                {builtIn ? <Check /> : <span aria-hidden className="size-4 shrink-0" />}
                <span className="truncate">Main list</span>
              </DropdownMenuItem>
            )}
            {[...(viewer ? builtins.map((group) => group.section) : []), ...personal].map((target) => {
              const current = target.id === section.id;
              return (
                <DropdownMenuItem
                  key={target.id}
                  role="menuitemradio"
                  aria-checked={current}
                  disabled={current || (isBuiltInSection(target.id) && workspaceBuiltIn(node, viewer) !== target.id)}
                  onSelect={() => move(node.item.workspace.id, target.id)}
                >
                  {current ? <Check /> : <span aria-hidden className="size-4 shrink-0" />}
                  <span className="truncate">{target.name}</span>
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator /><DropdownMenuItem onSelect={() => createCloudSectionForWorkspace(orgId, node.item.workspace.id, projects)}><Plus />New section…</DropdownMenuItem>
          </DropdownMenuSubContent></DropdownMenuSub>
        </WorkspaceEntry>)}
      </SortableContext>
      {!visible.length && (builtIn ? (
        <p data-testid="cloud-section-empty" className="py-1 pl-6 pr-2 text-xs text-faint">{section.id === SHARED_WORKSPACES ? "No shared workspaces" : "No workspaces yet"}</p>
      ) : (
        <p data-testid="cloud-section-empty" className="mx-2 my-1 rounded-md border border-dashed border-border/70 px-2.5 py-1.5 text-xs text-faint">Drag a workspace here</p>
      ))}
    </WorkspaceSection>;
  };
  const dragOverlay = draggingName ? (
    <div className="pointer-events-none flex h-[30px] w-[220px] max-w-[80vw] -rotate-2 items-center gap-2 rounded-md border border-info/60 bg-popover px-2.5 text-xs text-foreground shadow-lg">
      <GripVertical className="size-3 shrink-0 text-faint" />
      <span className="truncate">{draggingName}</span>
    </div>
  ) : null;
  return <DndContext key={scope} sensors={sensors} collisionDetection={sectionCollision} accessibility={{ announcements: { onDragStart: ({ active }) => `Picked up ${active.data.current?.name ?? "workspace"}. Use arrow keys to choose a section.`, onDragOver: ({ over }) => over ? `Over ${over.data.current?.name ?? "section"}` : "Outside a section", onDragEnd: ({ over }) => over ? "Workspace layout updated" : "Move canceled", onDragCancel: () => "Move canceled" } }} onDragStart={({ active }) => {
    setDraggingName(typeof active.data.current?.name === "string" ? active.data.current.name : "workspace");
  }} onDragCancel={() => {
    setDraggingName(null);
  }} onDragEnd={({ active, over }) => {
    setDraggingName(null);
    const target = over?.data.current?.section;
    const workspaceId = active.data.current?.workspaceId;
    if (typeof target === "string" && typeof workspaceId === "string") move(workspaceId, target);
  }}>
    {!useFlatProjects && builtins.map(renderGroup)}
    <WorkspaceFollowingSection orgId={orgId} />
    {!useFlatProjects && groups.map(renderGroup)}
    {fallback.filter((project) => !filtered || filter.showsProject(project.key)).map((project) => <CloudProjectGroup key={project.key} project={project} onLifecycle={onLifecycle} />)}
    {typeof document !== "undefined" && createPortal(<DragOverlay dropAnimation={!reduced ? undefined : null}>{dragOverlay}</DragOverlay>, document.body)}
  </DndContext>;
}

function WorkspaceSection({ orgId, section, count, filtered, children }: { orgId: string; section: CloudSidebarSection; count: number | null; filtered: boolean; children: ReactNode }) {
  const builtIn = isBuiltInSection(section.id);
  const personal = useCloudSidebarSections(orgId).filter((entry) => !isBuiltInSection(entry.id));
  const index = personal.findIndex((entry) => entry.id === section.id);
  const menu = useRowMenu();
  const [creating, setCreating] = useState(() => !builtIn && takeRenameRequest(section.id));
  const [renaming, setRenaming] = useState(creating);
  const open = !section.collapsed || filtered;
  const drop = useDroppable({ id: `zone:${section.id}`, data: { section: section.id, name: section.name } });
  const toggle = () => updateCloudSection(orgId, section.id, { collapsed: open });
  return <section role="group" ref={drop.setNodeRef} aria-label={`${section.name} section`} data-testid="cloud-section" data-section={section.id} className={cn("mb-1 min-w-0 rounded-md", drop.isOver && "bg-info/10 ring-1 ring-inset ring-info/45")}>
    <div className={cn(actionRow, "relative flex h-7 min-w-0 items-center gap-1 rounded-lg pl-2.5 pr-1 transition-colors duration-150 hover:bg-surface-hover")} data-testid="cloud-section-row" {...menu.surface} onKeyDown={(event) => { menu.surface.onKeyDown?.(event); if (!builtIn && !renaming && event.key === "F2") { event.preventDefault(); setRenaming(true); } }}>
      {renaming ? <SectionNameInput creating={creating} name={creating ? "" : section.name} onDone={(name) => { if (creating && (name === null || !name.trim())) deleteCloudSection(orgId, section.id); else if (name !== null) renameCloudSection(orgId, section.id, name); setCreating(false); setRenaming(false); }} /> : <button type="button" data-row-trigger aria-expanded={open} aria-label={`${section.name} section`} onClick={(event) => { if (event.detail > 0) event.currentTarget.blur(); toggle(); }} onDoubleClick={() => { if (!builtIn) setRenaming(true); }} className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none">
        <ChevronDown aria-hidden className={cn("size-3 shrink-0 text-faint transition-transform", !open && "-rotate-90")} />
        {section.icon ? <span aria-hidden className="shrink-0 text-xs">{section.icon}</span> : !builtIn && <Folder aria-hidden className="size-3 shrink-0 text-faint" />}
        <span data-testid="cloud-section-name" className="min-w-0 flex-1 truncate text-xs font-medium text-faint transition-colors group-hover/row:text-muted-foreground">{section.name}</span>
        {count !== null && <span data-row-meta className={cn("inline-flex w-6 shrink-0 items-center justify-center text-xs tabular-nums text-faint", yieldsToRowActions)} aria-label={`${count} workspaces`}>{count}</span>}
      </button>}
      {!renaming && <RowActions persistent open={menu.open}><DropdownMenu {...menu.root}>
        <DropdownMenuTrigger asChild {...menu.trigger}><Button variant="ghost" size="icon-xs" aria-label={`Menu for section ${section.name}`}><EllipsisVertical /></Button></DropdownMenuTrigger>
        <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-60" onCloseAutoFocus={keepFocusForNameField}>
          <DropdownMenuItem onSelect={() => createCloudSection(orgId)}><FolderPlus />New section…</DropdownMenuItem>
          <DropdownMenuItem disabled={builtIn} onSelect={() => { holdMenuFocus(); setRenaming(true); }}><Pencil />Rename section</DropdownMenuItem>
          <DropdownMenuSub><DropdownMenuSubTrigger disabled={builtIn}><Folder />Change icon</DropdownMenuSubTrigger><DropdownMenuSubContent>
            <DropdownMenuItem onSelect={() => updateCloudSection(orgId, section.id, { icon: "" })}>Default icon</DropdownMenuItem>
            {ICONS.map((icon) => <DropdownMenuItem key={icon} onSelect={() => updateCloudSection(orgId, section.id, { icon })}><span aria-hidden>{icon}</span>{({ "📁": "Folder", "🚀": "Rocket", "⭐": "Star", "🔧": "Tools", "📦": "Package", "🌱": "Seedling", "🎯": "Target", "💼": "Briefcase" })[icon as "📁"]}</DropdownMenuItem>)}
          </DropdownMenuSubContent></DropdownMenuSub>
          <DropdownMenuSub><DropdownMenuSubTrigger>Sort by<span className="ml-auto text-faint">{CLOUD_SECTION_SORTS.find((sort) => sort.id === (section.sort ?? "active"))?.label}</span></DropdownMenuSubTrigger><DropdownMenuSubContent>
            {CLOUD_SECTION_SORTS.map((sort) => {
              const active = sort.id === (section.sort ?? "active");
              return <DropdownMenuItem key={sort.id} role="menuitemradio" aria-checked={active} onSelect={() => updateCloudSection(orgId, section.id, { sort: sort.id })}>
                {active ? <Check /> : <span aria-hidden className="size-4 shrink-0" />}
                <span>{sort.label}</span>
              </DropdownMenuItem>;
            })}
          </DropdownMenuSubContent></DropdownMenuSub>
          <DropdownMenuItem onSelect={toggle}><ChevronDown />{open ? "Collapse section" : "Expand section"}</DropdownMenuItem>
          {!builtIn && <>
            <DropdownMenuItem disabled={index === 0} onSelect={() => moveCloudSection(orgId, section.id, -1)}><ArrowUp />Move up</DropdownMenuItem>
            <DropdownMenuItem disabled={index === personal.length - 1} onSelect={() => moveCloudSection(orgId, section.id, 1)}><ArrowDown />Move down</DropdownMenuItem>
          </>}
          <DropdownMenuSeparator /><DropdownMenuItem disabled={builtIn} destructive onSelect={() => deleteCloudSection(orgId, section.id)}><Trash2 />Delete section</DropdownMenuItem>
          {builtIn && <DropdownMenuLabel className="font-normal normal-case tracking-normal">Built-in sections can't be deleted</DropdownMenuLabel>}
        </DropdownMenuContent>
      </DropdownMenu></RowActions>}
    </div>
    <FoldBody open={open} className="min-w-0">{children}</FoldBody>
  </section>;
}

function WorkspaceEntry({ node, projectKey, section, onLifecycle, children }: { node: CloudWorkspaceNode; projectKey?: string; section: string; onLifecycle: Lifecycle; children: ReactNode }) {
  const reduced = useReducedMotion();
  const drag = useSortable({ id: node.key, data: { section, workspaceId: node.item.workspace.id, name: node.item.workspace.name }, transition: !reduced ? undefined : null });
  return <div ref={drag.setNodeRef} style={{ transform: CSS.Translate.toString(drag.transform), transition: reduced ? undefined : drag.transition }} className={cn("group/entry relative flex min-w-0 items-start", drag.isDragging && "opacity-40")}>
    <div className="pointer-events-none absolute left-0 top-0 z-10 h-8 w-3.5">
      <button ref={drag.setActivatorNodeRef} type="button" aria-label={`Move workspace ${node.item.workspace.name}`} className="pointer-events-auto absolute left-0 top-1/2 flex size-4 -translate-y-1/2 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 outline-none transition-opacity group-hover/entry:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50" style={{ touchAction: "none" }} {...drag.attributes} {...drag.listeners}><GripVertical className="size-3" /></button>
    </div>
    <ul className="min-w-0 flex-1"><WorkspaceRows node={node} projectKey={projectKey} named open onLifecycle={onLifecycle} extraActions={children} /></ul>
  </div>;
}
