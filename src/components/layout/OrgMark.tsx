/** An organization's mark on its row: its avatar when set, else its initial on the accent colour (02.04, PRO-163). The sidebar and the Settings menu draw it. */
export function OrgMark({ name, avatarUrl }: { name: string; avatarUrl?: string | null }) {
  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt=""
        aria-hidden
        className="size-4 shrink-0 rounded-[5px] object-cover"
        data-testid="cloud-org-mark"
      />
    );
  }
  return (
    <span aria-hidden className="grid size-4 shrink-0 place-items-center rounded-[5px] bg-accent text-support font-bold leading-none text-accent-foreground" data-testid="cloud-org-mark">
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}
