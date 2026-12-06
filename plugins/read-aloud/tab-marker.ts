// Puts a speaker on the open-chat tab of the thread being read.
//
// bb's row status (experimental_setThreadRowStatus) reaches the sidebar but not
// the tab bar, and no plugin surface reaches the tabs. So this decorates the tab
// directly: one small span of our own, re-added if bb re-renders the tab and
// removed when reading stops. If bb changes its markup, the speaker simply does
// not appear; nothing else depends on it.
//
// bb markup relied on (seen in bb 0.51): `[role=tablist][aria-label="Open
// chats"]` holding `[role=tab]` elements labelled with the thread title, the
// title text in a `.truncate` span; sidebar rows carry `data-sidebar-thread-id`
// and the title in `title`.

const MARK = "data-read-aloud-speaker";
const SPEAKER_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:100%;height:100%">' +
  '<path d="M13 4.5a1 1 0 0 0-1.7-.7L7.2 8H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 16h3.2l4.1 4.2a1 1 0 0 0 1.7-.7v-15z"/>' +
  '<path d="M16.2 8.3a1 1 0 0 1 1.4 0 5.5 5.5 0 0 1 0 7.4 1 1 0 0 1-1.4-1.4 3.5 3.5 0 0 0 0-4.6 1 1 0 0 1 0-1.4z"/>' +
  '<path d="M19.1 5.4a1 1 0 0 1 1.4 0 9.5 9.5 0 0 1 0 13.2 1 1 0 0 1-1.4-1.4 7.5 7.5 0 0 0 0-10.4 1 1 0 0 1 0-1.4z"/></svg>';

function tabs(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Open chats"] [role="tab"]'));
}

/** The title of a thread, as its tab is labelled: from its sidebar row, else the selected tab. */
export function threadTitle(threadId: string): string | null {
  const row = Array.from(document.querySelectorAll("[data-sidebar-thread-id]")).find(
    (element) => element.getAttribute("data-sidebar-thread-id") === threadId,
  );
  const fromRow = row?.getAttribute("title")?.trim();
  if (fromRow) return fromRow;
  const selected = tabs().find((tab) => tab.getAttribute("aria-selected") === "true");
  return selected?.getAttribute("aria-label")?.trim() || null;
}

let wanted: { title: string; paused: boolean } | null = null;
let observer: MutationObserver | null = null;
let scheduled = false;

function apply(): void {
  scheduled = false;
  const target = wanted === null ? undefined : tabs().find((tab) => tab.getAttribute("aria-label")?.trim() === wanted?.title);
  for (const mark of Array.from(document.querySelectorAll<HTMLElement>(`[${MARK}]`))) {
    if (target === undefined || !target.contains(mark)) mark.remove();
  }
  if (target === undefined || wanted === null) return;
  let mark = target.querySelector<HTMLElement>(`[${MARK}]`);
  if (mark === null) {
    mark = document.createElement("span");
    mark.setAttribute(MARK, "");
    mark.setAttribute("role", "img");
    mark.innerHTML = SPEAKER_SVG;
    mark.style.cssText = "display:inline-flex;flex-shrink:0;width:13px;height:13px;color:#B44FD9";
    const title = target.querySelector(".truncate");
    if (title !== null && title.parentElement === target) target.insertBefore(mark, title);
    else target.appendChild(mark);
  }
  const label = wanted.paused ? "Read aloud paused" : "Reading aloud";
  if (mark.getAttribute("aria-label") !== label) {
    mark.setAttribute("aria-label", label);
    mark.title = label;
    mark.classList.toggle("animate-pulse", !wanted.paused);
  }
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(apply);
}

/** Shows the speaker on the tab titled `title`, or removes it (null). */
export function markTab(title: string | null, paused = false): void {
  wanted = title === null ? null : { title, paused };
  if (wanted !== null && observer === null) {
    // bb re-renders tabs as chats open, close and change; keep the mark on.
    observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
  } else if (wanted === null && observer !== null) {
    observer.disconnect();
    observer = null;
  }
  apply();
}
