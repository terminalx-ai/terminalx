/**
 * Promote GFM footnote definitions (`section[data-footnotes]`) into inline Tufte
 * side notes beside each footnote reference inside a Tufte markdown preview (PRO-168).
 */
export function syncTufteSidenotes(container: HTMLElement | null, enabled: boolean) {
  if (!container) return;

  // Clean up any previously injected sidenotes before re-evaluating.
  for (const existing of container.querySelectorAll("[data-tufte-sidenote]")) {
    existing.remove();
  }
  container.removeAttribute("data-sidenotes-ready");

  if (!enabled) return;

  const section = container.querySelector("section[data-footnotes]");
  if (!section) return;

  const definitions = new Map<string, string>();
  for (const li of section.querySelectorAll("li[id]")) {
    const clone = li.cloneNode(true) as HTMLElement;
    for (const backref of clone.querySelectorAll("a[data-footnote-backref]")) {
      backref.remove();
    }
    const text = clone.textContent?.trim();
    if (text) definitions.set(li.id, text);
  }

  let promoted = 0;
  for (const ref of container.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]")) {
    const href = ref.getAttribute("href") ?? "";
    const targetId = href.startsWith("#") ? decodeURIComponent(href.slice(1)) : "";
    const text = targetId ? definitions.get(targetId) : undefined;
    if (!text) continue;

    const sup = ref.closest("sup") ?? ref;
    const note = document.createElement("span");
    note.className = "tufte-sidenote";
    note.setAttribute("data-tufte-sidenote", targetId);

    const num = document.createElement("span");
    num.className = "tufte-sidenote-number";
    num.textContent = ref.textContent?.trim() ?? String(promoted + 1);

    note.append(num, document.createTextNode(text));
    sup.insertAdjacentElement("afterend", note);
    promoted++;
  }

  if (promoted > 0) {
    container.setAttribute("data-sidenotes-ready", "true");
  }
}
