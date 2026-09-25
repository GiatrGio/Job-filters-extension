// Job-card decoration — "you already looked at this one".
//
// Badges every job card in LinkedIn's list with what we already know about that
// job from local memory: the filter verdict we gave it, the CV match, and
// whether it is in the tracker. Everything comes from chrome.storage.local, so
// scrolling a list of 200 jobs costs zero API calls, zero LLM tokens and
// nothing off the user's monthly count.
//
// There is deliberately NO "seen before" badge: LinkedIn already marks viewed
// jobs itself, and a second one next to it is noise (2026-09-18). The visit
// record is still kept — it is what the badges are pruned by, and it is there
// if we ever want to say something LinkedIn's flag cannot.
//
// Three things make this hard, and each one is why other extensions' versions
// of this feature disappoint:
//
//   1. The list is VIRTUALISED. LinkedIn mounts and unmounts cards as you
//      scroll, so anything applied once is gone by the next screenful. We
//      re-decorate on mutation, and a stamp on each card keeps a repeat pass at
//      a handful of attribute reads.
//   2. The list is often NOT in the top document — LinkedIn renders pages into
//      a same-origin /preload/ iframe (see the 2026-06-05 note in
//      jobs-v1.extractor.ts). We decorate every readable document.
//   3. Class names ROTATE for some accounts (the hashed-class A/B variant). The
//      adapter anchors on the job link instead; see cards-v1.adapter.ts.
//
// Styling is applied as inline declarations rather than a stylesheet: it needs
// to work identically in the top document and inside the preload iframe, and it
// sidesteps LinkedIn's Content-Security-Policy entirely.

import { formatSeenDate, isVerdictCurrent, readJobMemory } from "@/lib/jobMemory";
import {
  candidateDocuments,
  cardTitle,
  DECORATION_ATTR,
  getJobIdFromUrl,
  isLanguageSupported,
  jobIdAt,
  NO_SIGNALS,
  readCardSignals,
  scanAllJobCards,
  uiLanguage,
} from "@/lib/linkedin";
import type { JobCardSignals } from "@/lib/linkedin";
import { extensionAlive } from "./lifecycle";
import {
  getListFilters,
  JOB_MEMORY_KEY,
  LIST_FILTERS_KEY,
  setListFilterStats,
} from "@/lib/storage";
import { DEFAULT_LIST_FILTERS } from "@/shared/types";
import type {
  ExtensionMessage,
  JobEvidenceLine,
  JobMemoryEntry,
  JobMemoryIndex,
  JobTrackerSummary,
  ListFilterSettings,
  ListFilterStats,
} from "@/shared/types";

// Marks every node we create, so the observer can tell our own mutations apart
// from LinkedIn's and we never react to ourselves. Defined next to the list
// adapters because the signal reader has to skip our text too.
const OWNED_ATTR = DECORATION_ATTR;
// Set on LinkedIn's own card element. Holds a signature of what we rendered, so
// an unchanged card is skipped on the next pass.
const STAMP_ATTR = "data-canvasjob-stamp";
const ROW_ATTR = "data-canvasjob-badges";
// A card the user asked us to hide. Its own children are switched off and a
// one-line stub takes their place — see collapseCard().
const COLLAPSED_ATTR = "data-canvasjob-collapsed";
// Set on each of LinkedIn's own children while a card is collapsed. The value
// is that child's previous inline `display`, so restoring is exact rather than
// a guess at what LinkedIn had there.
const CHILD_HIDDEN_ATTR = "data-canvasjob-hidden-child";
const STUB_ATTR = "data-canvasjob-stub";

// How many cards a single pass may (re)build. Scanning is cheap and a card that
// is already up to date costs two attribute reads, so this only bounds the
// first pass over a long list — the runner immediately schedules another one,
// which keeps a burst of work off the frame the user is scrolling in.
const MAX_DECORATIONS_PER_PASS = 40;
const PASS_THROTTLE_MS = 200;
// requestAnimationFrame does not fire in a background tab; this runs the pass
// regardless so a hidden tab still ends up decorated (and never stuck).
const HIDDEN_TAB_BACKSTOP_MS = 300;
// Safety net for mutations the observer filtered out or never saw (iframes
// swapped in wholesale, cards re-rendered without touching our ancestors).
const SWEEP_MS = 3_000;
const POPOVER_OPEN_DELAY_MS = 120;
const POPOVER_CLOSE_DELAY_MS = 180;

type ChipTone = "emerald" | "red" | "teal" | "muted" | "solid";

// Light chips with dark text. They read correctly on LinkedIn's dark theme too
// — brighter against a dark card, but never low-contrast, which is the failure
// mode that matters.
const TONES: Record<ChipTone, { bg: string; border: string; fg: string }> = {
  emerald: { bg: "#ecfdf5", border: "#a7f3d0", fg: "#047857" },
  red: { bg: "#fef2f2", border: "#fecaca", fg: "#b91c1c" },
  teal: { bg: "#f0fdfa", border: "#99f6e4", fg: "#0f766e" },
  muted: { bg: "#f4f4f5", border: "#e4e4e7", fg: "#52525b" },
  solid: { bg: "#14b8a6", border: "#14b8a6", fg: "#04302c" },
};

const ICON_CHECK = "M20 6 9 17l-5-5";
const ICON_CROSS = "M18 6 6 18M6 6l12 12";

function applyStyles(el: HTMLElement, styles: Record<string, string>): void {
  for (const [property, value] of Object.entries(styles)) {
    el.style.setProperty(property, value);
  }
}

function createIcon(doc: Document, path: string): SVGElement {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "10");
  svg.setAttribute("height", "10");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "3");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const d = doc.createElementNS("http://www.w3.org/2000/svg", "path");
  d.setAttribute("d", path);
  svg.appendChild(d);
  return svg;
}

function createChip(
  doc: Document,
  { label, tone, icon, interactive }: { label: string; tone: ChipTone; icon?: string; interactive?: boolean },
): HTMLElement {
  const chip = doc.createElement(interactive ? "button" : "span");
  chip.setAttribute(OWNED_ATTR, "chip");
  if (chip instanceof HTMLButtonElement) chip.type = "button";
  const palette = TONES[tone];
  applyStyles(chip, {
    display: "inline-flex",
    "align-items": "center",
    gap: "4px",
    height: "19px",
    padding: "0 7px",
    "border-radius": "4px",
    background: palette.bg,
    border: `1px solid ${palette.border}`,
    color: palette.fg,
    "font-family": "inherit",
    "font-size": "10px",
    "font-weight": "700",
    "line-height": "1",
    "white-space": "nowrap",
    cursor: interactive ? "pointer" : "default",
  });
  if (icon) chip.appendChild(createIcon(doc, icon));
  chip.appendChild(doc.createTextNode(label));
  return chip;
}

// --- what each chip says -----------------------------------------------------

function trackerChip(doc: Document, tracker: JobTrackerSummary): HTMLElement | null {
  switch (tracker.status) {
    case "saved":
      return createChip(doc, { label: "Tracked", tone: "teal" });
    case "applied": {
      const when = tracker.appliedAt ? ` ${formatSeenDate(Date.parse(tracker.appliedAt))}` : "";
      return createChip(doc, { label: `Applied${when}`, tone: "solid" });
    }
    case "interviewing":
      return createChip(doc, { label: "Interviewing", tone: "solid" });
    case "offer":
      return createChip(doc, { label: "Offer", tone: "solid" });
    case "rejected":
      return createChip(doc, { label: "Rejected", tone: "muted" });
    case "withdrawn":
      return createChip(doc, { label: "Withdrawn", tone: "muted" });
    default:
      return null;
  }
}

function verdictChip(doc: Document, entry: JobMemoryEntry): HTMLElement | null {
  const verdict = entry.verdict;
  if (!verdict || verdict.total === 0) return null;
  // A job only "fails" when something was actually contradicted. A filter the
  // posting is silent about stays unknown and must not turn the card red.
  const tone: ChipTone = verdict.failed > 0 ? "red" : "emerald";
  const chip = createChip(doc, {
    label: `${verdict.passed} of ${verdict.total} filters`,
    tone,
    icon: verdict.failed > 0 ? ICON_CROSS : ICON_CHECK,
    interactive: Boolean(verdict.lines?.length),
  });
  if (verdict.lines?.length) {
    chip.setAttribute("aria-expanded", "false");
    chip.setAttribute(
      "aria-label",
      `${verdict.passed} of ${verdict.total} filters passed — show what we found`,
    );
  }
  if (verdict.lines?.length) attachPopover(doc, chip, entry, verdict.lines);
  return chip;
}

function fitChip(doc: Document, entry: JobMemoryEntry): HTMLElement | null {
  if (typeof entry.fit !== "number") return null;
  return createChip(doc, { label: `Match ${entry.fit}/5`, tone: entry.fit >= 3 ? "teal" : "muted" });
}

// --- the badge row -----------------------------------------------------------

function buildRow(doc: Document, entry: JobMemoryEntry, verdictIsCurrent: boolean): HTMLElement | null {
  const chips = [
    verdictIsCurrent ? verdictChip(doc, entry) : null,
    verdictIsCurrent ? fitChip(doc, entry) : null,
    entry.tracker ? trackerChip(doc, entry.tracker) : null,
  ].filter((c): c is HTMLElement => c !== null);
  if (chips.length === 0) return null;

  const row = doc.createElement("div");
  row.setAttribute(OWNED_ATTR, "row");
  row.setAttribute(ROW_ATTR, "");
  applyStyles(row, {
    display: "flex",
    "flex-wrap": "wrap",
    "align-items": "center",
    gap: "5px",
    "margin-top": "6px",
    // NEVER set the `flex` shorthand here. LinkedIn's card container is a flex
    // ROW, and a `flex: 1 0 100%` item inside it refuses to shrink: the card's
    // text column collapsed to one character per line (seen 2026-09-18). A
    // block child of a block host fills the line on its own, and `grid-column`
    // is inert unless the host really is a grid. The flex case is handled in
    // placeRow() instead, where the host's own layout is known.
    "grid-column": "1 / -1",
    "min-width": "0",
    "max-width": "100%",
    "box-sizing": "border-box",
    // LinkedIn covers most cards with a full-bleed link overlay. Without a
    // stacking context of our own, every click on a chip would be swallowed by
    // it and navigate away instead.
    position: "relative",
    "z-index": "2",
  });
  for (const chip of chips) row.appendChild(chip);
  return row;
}

// Signature of everything the row renders. An unchanged card is skipped, which
// is what keeps a pass cheap while the user scrolls.
function stampFor(jobId: string, entry: JobMemoryEntry, verdictIsCurrent: boolean): string {
  const verdict = verdictIsCurrent && entry.verdict ? `${entry.verdict.sig}:${entry.verdict.passed}/${entry.verdict.total}` : "-";
  const fit = verdictIsCurrent && typeof entry.fit === "number" ? entry.fit : "-";
  const tracker = entry.tracker ? `${entry.tracker.status}:${entry.tracker.appliedAt ?? ""}` : "-";
  return [jobId, verdict, fit, tracker].join("|");
}

// Only a HORIZONTAL flex container is dangerous to append to: a new item lands
// beside the existing content and competes for width. A column flex, a grid
// (the row spans every track) and normal flow all stack it underneath, which is
// what we want.
function isRowFlex(el: HTMLElement): boolean {
  try {
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (!style || !style.display.includes("flex")) return false;
    return !style.flexDirection.startsWith("column");
  } catch {
    return false;
  }
}

// An element node from any document. `instanceof HTMLElement` is false for
// nodes inside the preload iframe, whose elements belong to that frame's own
// HTMLElement class.
function isElement(node: Node | null): node is HTMLElement {
  return node !== null && node.nodeType === 1 && "style" in node;
}

// The child of a row-flex container that holds the card's text — the column
// with the title and company in it, as opposed to the logo. Chosen by text
// length, so it needs no class names, and skipped if it is itself a row flex.
function textColumnOf(host: HTMLElement): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestLength = 0;
  for (const child of Array.from(host.children)) {
    if (!isElement(child)) continue;
    if (child.hasAttribute(OWNED_ATTR)) continue;
    if (isRowFlex(child)) continue;
    const length = (child.textContent ?? "").trim().length;
    // A logo or icon column has little or no text of its own.
    if (length < 10 || length <= bestLength) continue;
    best = child;
    bestLength = length;
  }
  return best;
}

// The one element child of `el` that is not ours, or null when there are
// none or several.
function soleChild(el: HTMLElement): HTMLElement | null {
  let only: HTMLElement | null = null;
  for (const child of Array.from(el.children)) {
    if (child.hasAttribute(OWNED_ATTR)) continue;
    if (!isElement(child) || only) return null;
    only = child;
  }
  return only;
}

// Never stepped into: a row inside a link or button would open the job on
// every click on a chip.
function isInteractive(el: HTMLElement): boolean {
  return el.matches("a, button, [role='link'], [role='button']");
}

// How many single-child wrappers we step through on the way to the card's
// padded box. LinkedIn uses one or two; more means we are somewhere odd.
const MAX_WRAPPERS = 4;

// Where the badge row goes: inside the card's padded box, in its text column,
// under the title where the eye already is. LinkedIn wraps that box in plain
// single-child elements, so we step down through them, and when we reach a
// flex ROW (logo beside a text column) we go into the text column rather than
// adding a third item beside them.
//
// Measured live on 2026-09-25, both results pages:
//   /jobs/search/          li > div > div.job-card-container (row flex,
//                          padded) > [text column, actions]. Stepping only one
//                          level (the old rule) left the row in the bare div,
//                          BELOW the card and flush with the list's edge.
//   /jobs/search-results/  card[role=button] > column flex (padded) > row flex
//                          > [logo, text column].
function hostFor(card: HTMLElement): HTMLElement {
  let host = card;
  for (let depth = 0; depth < MAX_WRAPPERS; depth += 1) {
    const only = soleChild(host);
    if (!only || isInteractive(only)) break;
    if (isRowFlex(only)) return textColumnOf(only) ?? host;
    host = only;
  }
  return host;
}

// The last of the host's own lines that takes up space — on the old UI that is
// the "Viewed · Promoted" footer. Screen-reader-only spans are 1px and skipped.
function lastLineOf(host: HTMLElement): HTMLElement | null {
  for (let i = host.children.length - 1; i >= 0; i -= 1) {
    const child = host.children[i];
    if (!isElement(child) || child.hasAttribute(OWNED_ATTR)) continue;
    const box = child.getBoundingClientRect();
    if (box.width > 2 && box.height > 2) return child;
  }
  return null;
}

// Append the row so it lands on its own line whatever the host's layout is.
// Normal flow, a column flex and a grid (`grid-column: 1 / -1`) all do that by
// themselves. A row flex is the one case that needs help — and the only case
// where we touch LinkedIn's own style, by letting it wrap, which changes
// nothing until something (our row) actually asks for a new line.
//
// Then line it up with the text. LinkedIn indents the lines under the title
// past the logo with a margin, not a column (live, 2026-09-25: the footer at
// 228px, the text column's own edge at 160px, under the logo), so the row
// takes the left edge of the last line above it. In a frame that is not laid
// out every box is empty and the row simply keeps the host's edge.
function placeRow(host: HTMLElement, row: HTMLElement): void {
  if (isRowFlex(host)) {
    host.style.setProperty("flex-wrap", "wrap");
    row.style.setProperty("flex-basis", "100%");
  }
  const above = lastLineOf(host);
  host.appendChild(row);
  if (!above) return;
  const indent = above.getBoundingClientRect().left - row.getBoundingClientRect().left;
  if (indent >= 1 && indent < 160) row.style.setProperty("margin-left", `${Math.round(indent)}px`);
}

function removeRows(card: HTMLElement): void {
  for (const row of Array.from(card.querySelectorAll(`[${ROW_ATTR}]`))) row.remove();
}

// --- the evidence popover ----------------------------------------------------
//
// One per document, positioned from the chip's box and pinned to the viewport
// so a card with overflow:hidden can never clip it.

const popovers = new WeakMap<Document, HTMLElement>();
const popoverTimers = new WeakMap<Document, ReturnType<typeof setTimeout>>();

function hidePopover(doc: Document): void {
  const timer = popoverTimers.get(doc);
  if (timer) clearTimeout(timer);
  popovers.get(doc)?.remove();
  popovers.delete(doc);
}

function buildPopover(doc: Document, entry: JobMemoryEntry, lines: JobEvidenceLine[]): HTMLElement {
  const panel = doc.createElement("div");
  panel.setAttribute(OWNED_ATTR, "popover");
  panel.setAttribute("role", "tooltip");
  applyStyles(panel, {
    position: "fixed",
    "max-width": "340px",
    "box-sizing": "border-box",
    background: "#ffffff",
    border: "1px solid #d4d4d8",
    "border-radius": "9px",
    "box-shadow": "0 10px 24px rgba(15,23,42,0.18)",
    padding: "11px 12px",
    "z-index": "2147483000",
    font: "400 11px/1.45 inherit",
    color: "#18181b",
  });

  if (entry.title) {
    const header = doc.createElement("div");
    applyStyles(header, { "font-weight": "700", "margin-bottom": "8px", color: "#0f172a" });
    header.textContent = entry.title;
    panel.appendChild(header);
  }

  for (const line of lines) {
    const item = doc.createElement("div");
    applyStyles(item, { display: "flex", gap: "7px", "margin-bottom": "6px" });

    const mark = doc.createElement("span");
    applyStyles(mark, {
      "flex-shrink": "0",
      "margin-top": "2px",
      color: line.pass === true ? "#047857" : line.pass === false ? "#b91c1c" : "#a1a1aa",
    });
    mark.appendChild(createIcon(doc, line.pass === false ? ICON_CROSS : ICON_CHECK));

    const text = doc.createElement("span");
    const name = doc.createElement("span");
    applyStyles(name, { display: "block", "font-weight": "600" });
    name.textContent = line.filter;
    const evidence = doc.createElement("span");
    applyStyles(evidence, { display: "block", color: "#71717a" });
    evidence.textContent = line.evidence;
    text.appendChild(name);
    text.appendChild(evidence);

    item.appendChild(mark);
    item.appendChild(text);
    panel.appendChild(item);
  }

  const footer = doc.createElement("div");
  applyStyles(footer, {
    "border-top": "1px solid #f1f1f3",
    "padding-top": "7px",
    "margin-top": "2px",
    color: "#a1a1aa",
    "font-size": "10px",
  });
  footer.textContent = `From your saved result${
    entry.verdict ? ` · checked ${formatSeenDate(entry.verdict.at)}` : ""
  } — nothing off your monthly count.`;
  panel.appendChild(footer);

  return panel;
}

function showPopover(doc: Document, anchor: HTMLElement, entry: JobMemoryEntry, lines: JobEvidenceLine[]): void {
  hidePopover(doc);
  const panel = buildPopover(doc, entry, lines);
  doc.body.appendChild(panel);
  popovers.set(doc, panel);

  const view = doc.defaultView;
  const rect = anchor.getBoundingClientRect();
  const width = panel.offsetWidth || 340;
  const height = panel.offsetHeight || 200;
  const viewportWidth = view?.innerWidth ?? 1024;
  const viewportHeight = view?.innerHeight ?? 768;
  const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
  // Below the chip when there is room, above it otherwise.
  const top = rect.bottom + height + 8 < viewportHeight ? rect.bottom + 6 : Math.max(8, rect.top - height - 6);
  applyStyles(panel, { left: `${left}px`, top: `${top}px` });

  panel.addEventListener("mouseenter", () => {
    const timer = popoverTimers.get(doc);
    if (timer) clearTimeout(timer);
  });
  panel.addEventListener("mouseleave", () => scheduleHide(doc));
}

function scheduleHide(doc: Document): void {
  const existing = popoverTimers.get(doc);
  if (existing) clearTimeout(existing);
  popoverTimers.set(
    doc,
    setTimeout(() => hidePopover(doc), POPOVER_CLOSE_DELAY_MS),
  );
}

function attachPopover(
  doc: Document,
  chip: HTMLElement,
  entry: JobMemoryEntry,
  lines: JobEvidenceLine[],
): void {
  let openTimer: ReturnType<typeof setTimeout> | null = null;

  chip.addEventListener("mouseenter", () => {
    const pending = popoverTimers.get(doc);
    if (pending) clearTimeout(pending);
    openTimer = setTimeout(() => showPopover(doc, chip, entry, lines), POPOVER_OPEN_DELAY_MS);
  });
  chip.addEventListener("mouseleave", () => {
    if (openTimer) clearTimeout(openTimer);
    scheduleHide(doc);
  });
  // Click works for touch and keyboard, and must never reach LinkedIn's card
  // link underneath — a chip is a disclosure, not a way into the job.
  chip.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const open = popovers.has(doc);
    if (open) hidePopover(doc);
    else showPopover(doc, chip, entry, lines);
    chip.setAttribute("aria-expanded", open ? "false" : "true");
  });
}

// --- folding a card the user asked to hide -----------------------------------
//
// Treatment chosen on 2026-09-18 after measuring the alternative on the live
// page: removing the card outright (`display: none` on LinkedIn's own list
// item) is what competing extensions do, and it is why people are disappointed
// by them. /jobs/search/ renders only 7 of 25 results in a sliding window, and
// hiding those 7 left the list 2340px tall and COMPLETELY BLANK — the other 18
// placeholders never rendered, scrolling included. With ad density measured at
// 7 of 7 on the first screen, "hide promoted" would routinely empty the search.
//
// So a hidden card keeps its place in the list and folds to one line instead.
// That recovers most of the height (a ~130px card becomes ~30px), can never
// produce an empty list, and leaves the user a visible, one-click way back.
//
// Revised 2026-09-25, after the first release (0.5.1) was pulled for looking
// buggy:
//   - A folded row carries the same chips as a full card — filters, match,
//     tracker status — so folding a job never hides what we already told the
//     user about it.
//   - A job the user opens during a search stays full-size until the next
//     search. Before, each job folded the moment the user moved on from it
//     (LinkedIn labels it "Viewed" on click) and every card below it jumped up
//     ~100px under the cursor.
//   - Pressing a switch is a fresh look: everything that matches folds at once,
//     jobs opened earlier in the search included, apart from the one that is
//     open. (A first attempt decided "opened" once, when each card first
//     appeared. Live, that made the switch look dead: the jobs the user had just
//     opened were exempt, and a card first seen before LinkedIn drew its
//     "Viewed" label never folded at all.)
//   - Cards the user shows again stay shown until the next search. Before, any
//     click on another job reset them: it changes `currentJobId` in the URL,
//     which counted as a navigation.

type HideReason = "promoted" | "opened";


// cards-v1's ancestor walk is the strategy that also resolves the job-DETAILS
// pane (it is the only way to reach a surface with no id attribute). Folding
// the pane would hide the posting the user is reading, so nothing found that
// way is ever folded. The cost is that the "more jobs for you" rails, which
// the same walk finds, stay unfolded — a miss, where the other mistake is a
// catastrophe.
const PANE_SOURCE = "cards-v1:ancestor-walk";

// Strategies that only ever resolve an item of a results list: the virtualised
// list's own id (/jobs/search/), the job-card component (/jobs/search-results/),
// and a list item around a job link. `data-job-id` is not one of them: LinkedIn
// also puts it on the details pane's Easy Apply button.
const LIST_ITEM_SOURCES = new Set(["cards-v2:occludable", "cards-v2:componentkey", "cards-v1:closest-li"]);

/**
 * What the decorator remembers about the list the user is looking at. Owned by
 * the runner and replaced wholesale when a new search starts (see searchKeyOf)
 * or a switch is pressed, so nothing here outlives the look it describes.
 */
export interface ListSession {
  // Jobs pulled back out of a folded row, one at a time.
  revealed: Set<string>;
  // "Show" in the side panel: nothing folds until the next search.
  revealAll: boolean;
  // Jobs the user opened since this session began: the open job, sampled from
  // the URL, and any card they clicked. They never fold within the session —
  // the user is working through them, and folding one as they move on shifts
  // the whole list under the cursor.
  touched: Set<string>;
}

export function newListSession(): ListSession {
  return { revealed: new Set(), revealAll: false, touched: new Set() };
}

// The parameters that say WHICH jobs a results page shows. Everything else —
// `currentJobId` above all, which changes on every click, plus tracking and
// referral noise — is ignored. An allowlist on purpose: if LinkedIn adds a
// parameter we do not know, two different searches share a session (a job
// opened in the first stays unfolded in the second, a harmless miss), where a
// denylist that missed a per-click parameter would bring the jumping list back.
const SEARCH_PARAMS = new Set(["keywords", "location", "geoId", "distance", "sortBy", "start", "savedSearchId"]);

/** Identifies the list on screen. Two URLs with the same key are the same search. */
export function searchKeyOf(url: string): string {
  try {
    const u = new URL(url, "https://www.linkedin.com");
    const kept = Array.from(u.searchParams.entries())
      // f_WT (workplace type), f_TPR (date posted), f_E (experience), …
      .filter(([name]) => SEARCH_PARAMS.has(name) || name.startsWith("f_"))
      .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
    return `${u.pathname.replace(/\/+$/, "")}?${new URLSearchParams(kept).toString()}`;
  } catch {
    return url;
  }
}

interface StubContent {
  reason: HideReason;
  title: string | null;
  entry: JobMemoryEntry | null;
  verdictIsCurrent: boolean;
}

// Everything the folded row renders. An unchanged row is left alone, which
// keeps an open evidence popover anchored while LinkedIn re-renders around it.
function stubSignature(jobId: string, content: StubContent): string {
  const chips = content.entry ? stampFor(jobId, content.entry, content.verdictIsCurrent) : jobId;
  return [content.reason, content.title ?? "", chips].join("|");
}

function buildStub(
  doc: Document,
  signature: string,
  { reason, title, entry, verdictIsCurrent }: StubContent,
  onReveal: () => void,
): HTMLElement {
  const row = doc.createElement("div");
  row.setAttribute(OWNED_ATTR, "stub");
  row.setAttribute(STUB_ATTR, signature);
  applyStyles(row, {
    display: "flex",
    // The chips wrap under the title when the list column is narrow (the side
    // panel takes ~400px off LinkedIn's width). The title truncates first.
    "flex-wrap": "wrap",
    "align-items": "center",
    gap: "4px 6px",
    width: "100%",
    "box-sizing": "border-box",
    margin: "0",
    padding: "6px 12px",
    // A translucent grey reads as "folded" on LinkedIn's light and dark themes
    // alike; the text keeps LinkedIn's own colour for the same reason.
    background: "rgba(113, 113, 122, 0.08)",
    color: "inherit",
    "font-family": "inherit",
    "font-size": "12px",
    "line-height": "1.3",
    cursor: "pointer",
    // Same reason as the badge row: LinkedIn lays a full-bleed link over most
    // cards, and without a stacking context of our own every click on the row
    // would open the job we were asked to hide.
    position: "relative",
    "z-index": "2",
  });

  // The reason as a word, no icon: at this size an icon read as a stray arrow
  // (checked against a mock list, 2026-09-25), and the word needs no legend.
  const why = doc.createElement("span");
  applyStyles(why, { "flex-shrink": "0", "font-weight": "600", opacity: "0.7" });
  why.textContent = reason === "promoted" ? "Promoted" : "Opened";
  if (reason === "opened" && entry && entry.visits > 0) {
    why.title = `Opened ${formatSeenDate(entry.lastSeenAt).toLowerCase()}`;
  }
  row.appendChild(why);

  const name = doc.createElement("span");
  applyStyles(name, {
    flex: "1 1 80px",
    "min-width": "0",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
  });
  name.textContent = title ?? "";
  row.appendChild(name);

  // The same chips a full card carries, built by the same code, so the two can
  // never drift apart — hovering "1 of 3 filters" replays the evidence here too.
  const chips = entry
    ? [
        verdictIsCurrent ? verdictChip(doc, entry) : null,
        verdictIsCurrent ? fitChip(doc, entry) : null,
        entry.tracker ? trackerChip(doc, entry.tracker) : null,
      ].filter((c): c is HTMLElement => c !== null)
    : [];
  for (const chip of chips) row.appendChild(chip);

  const show = doc.createElement("button");
  show.type = "button";
  show.textContent = "Show";
  show.setAttribute("aria-label", title ? `Show ${title}` : "Show this job");
  applyStyles(show, {
    "margin-left": "auto",
    "flex-shrink": "0",
    padding: "0 2px",
    background: "none",
    border: "0",
    color: "inherit",
    font: "inherit",
    "font-weight": "700",
    "text-decoration": "underline",
    "text-underline-offset": "2px",
    cursor: "pointer",
  });
  row.appendChild(show);

  // The whole row unfolds on click. The verdict chip stops its own clicks (it
  // opens the evidence instead), so it never unfolds the row by accident.
  row.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onReveal();
  });

  return row;
}

/**
 * Switch off LinkedIn's own content for this card and put a one-line row in
 * its place. Idempotent, and deliberately re-run on every pass rather than
 * trusted to a stamp: LinkedIn re-renders cards in place, and a child that
 * arrives after we folded would otherwise pop back into a folded card.
 */
function collapseCard(card: HTMLElement, jobId: string, content: StubContent, onReveal: () => void): void {
  for (const child of Array.from(card.children)) {
    if (!isElement(child)) continue;
    if (child.hasAttribute(OWNED_ATTR)) continue;
    if (child.hasAttribute(CHILD_HIDDEN_ATTR)) continue;
    // Remember what was there. Usually "", but LinkedIn does set inline
    // display on some rows and we must give exactly that back.
    child.setAttribute(CHILD_HIDDEN_ATTR, child.style.display);
    child.style.setProperty("display", "none", "important");
  }

  // The full-size badge row lives inside LinkedIn's (now hidden) content; the
  // folded row carries its own chips.
  removeRows(card);
  card.removeAttribute(STAMP_ATTR);
  card.setAttribute(COLLAPSED_ATTR, content.reason);

  const signature = stubSignature(jobId, content);
  const existing = card.querySelector<HTMLElement>(`[${STUB_ATTR}]`);
  if (existing?.getAttribute(STUB_ATTR) === signature) return;
  existing?.remove();
  card.appendChild(buildStub(card.ownerDocument, signature, content, onReveal));
}

/** Put a folded card back exactly as LinkedIn had it. */
function restoreCard(card: HTMLElement): void {
  for (const child of Array.from(card.querySelectorAll<HTMLElement>(`[${CHILD_HIDDEN_ATTR}]`))) {
    const previous = child.getAttribute(CHILD_HIDDEN_ATTR) ?? "";
    if (previous) child.style.setProperty("display", previous);
    else child.style.removeProperty("display");
    child.removeAttribute(CHILD_HIDDEN_ATTR);
  }
  for (const stub of Array.from(card.querySelectorAll(`[${STUB_ATTR}]`))) stub.remove();
  card.removeAttribute(COLLAPSED_ATTR);
}

// Whether a job counts as opened. Our own visit record comes first in spirit:
// it is language-independent and works on both results UIs, where LinkedIn's
// "Viewed" label is neither. Reading their label too widens the net to jobs
// opened on another device or before the extension was installed. A tracked
// job counts even with no visit here — it may have been added from the
// website — because being in the tracker says the user has dealt with it; its
// folded row still says "Applied".
function isOpened(entry: JobMemoryEntry | null, signals: () => JobCardSignals): boolean {
  return (entry?.visits ?? 0) > 0 || Boolean(entry?.tracker) || signals().viewed;
}

function hideReasonFor(
  settings: ListFilterSettings,
  signals: () => JobCardSignals,
  entry: JobMemoryEntry | null,
): HideReason | null {
  if (settings.hidePromoted && signals().promoted) return "promoted";
  if (settings.hideOpened && isOpened(entry, signals)) return "opened";
  return null;
}

// --- the decoration pass -----------------------------------------------------

export interface DecorationStats {
  scanned: number;
  decorated: number;
  cleared: number;
  // True when the pass hit its budget and cards are still waiting.
  truncated: boolean;
  hiddenPromoted: number;
  hiddenOpened: number;
  // Cards a switch would fold but the user asked to see (a row's "Show", or
  // "Show" in the side panel).
  revealed: number;
  // False when LinkedIn's UI language has no verified label lexicon. We then
  // read no signals at all rather than guess — see list/signals.ts.
  languageSupported: boolean;
  language: string;
}

export interface DecorationOptions {
  settings?: ListFilterSettings;
  // Per-search state; see ListSession. Tests pass one in to drive it.
  session?: ListSession;
  onReveal?: (jobId: string) => void;
  // The job currently open in the details pane. Never folded, and its details
  // pane carries no chips.
  currentJobId?: string | null;
}

/**
 * Bring every job card in `docs` in line with what memory says, and fold the
 * ones the user asked to hide. Pure with respect to storage — the caller
 * supplies the index, settings and session — so tests can drive it directly.
 */
export function decorateDocuments(
  docs: Document[],
  index: JobMemoryIndex,
  options: DecorationOptions = {},
): DecorationStats {
  const settings = options.settings ?? DEFAULT_LIST_FILTERS;
  const session = options.session ?? newListSession();
  const currentJobId = options.currentJobId ?? null;
  if (currentJobId) session.touched.add(currentJobId);

  // The top document declares the member's UI language; the preload iframe
  // often declares nothing, so take the first that says anything.
  const language = docs.map((doc) => uiLanguage(doc)).find((lang) => lang !== "") ?? "";
  const languageSupported = isLanguageSupported(language);
  const filtering = settings.hidePromoted || settings.hideOpened;

  const stats: DecorationStats = {
    scanned: 0,
    decorated: 0,
    cleared: 0,
    truncated: false,
    hiddenPromoted: 0,
    hiddenOpened: 0,
    revealed: 0,
    languageSupported,
    language,
  };
  const cards = scanAllJobCards(docs);

  for (const { jobId, card, source } of cards) {
    if (stats.decorated >= MAX_DECORATIONS_PER_PASS) {
      stats.truncated = true;
      break;
    }
    stats.scanned += 1;
    const doc = card.ownerDocument;
    const entry = index.jobs[jobId] ?? null;
    const verdictIsCurrent = entry ? isVerdictCurrent(index, entry) : false;

    // --- the open job, outside the results list ------------------------------
    // Its verdict and match are already in the side panel beside it; repeating
    // them in the details pane is noise (2026-09-25). Its card in the LIST
    // keeps its chips — stripping those on click would shift the list. So for
    // the open job only list items are decorated, whatever else LinkedIn tags
    // with its id: the pane's header (ancestor walk), its Easy Apply button
    // (`data-job-id`), or the next thing.
    if (jobId === currentJobId && !LIST_ITEM_SOURCES.has(source)) {
      if (card.hasAttribute(STAMP_ATTR) || card.querySelector(`[${ROW_ATTR}]`)) {
        removeRows(card);
        card.removeAttribute(STAMP_ATTR);
        stats.cleared += 1;
      }
      continue;
    }

    // --- fold, or unfold -----------------------------------------------------
    let signals: JobCardSignals | null = null;
    const readSignals = (): JobCardSignals =>
      (signals ??= languageSupported ? readCardSignals(card, language) : NO_SIGNALS);

    const foldable = source !== PANE_SOURCE;
    const match =
      filtering && foldable && !session.touched.has(jobId)
        ? hideReasonFor(settings, readSignals, entry)
        : null;
    const shownByUser = match !== null && (session.revealAll || session.revealed.has(jobId));

    if (match && !shownByUser) {
      const title = entry?.title ?? cardTitle(card);
      collapseCard(card, jobId, { reason: match, title, entry, verdictIsCurrent }, () =>
        options.onReveal?.(jobId),
      );
      if (match === "promoted") stats.hiddenPromoted += 1;
      else stats.hiddenOpened += 1;
      stats.decorated += 1;
      continue;
    }
    if (shownByUser) stats.revealed += 1;
    // Switch turned off, job shown again, or the card no longer matches.
    if (card.hasAttribute(COLLAPSED_ATTR)) {
      restoreCard(card);
      stats.cleared += 1;
    }

    if (!entry) {
      // Nothing remembered (or memory was pruned/cleared since). Leave the card
      // exactly as LinkedIn rendered it.
      if (card.hasAttribute(STAMP_ATTR)) {
        removeRows(card);
        card.removeAttribute(STAMP_ATTR);
        stats.cleared += 1;
      }
      continue;
    }

    const stamp = stampFor(jobId, entry, verdictIsCurrent);
    const rendered = card.querySelector(`[${ROW_ATTR}]`);
    if (card.getAttribute(STAMP_ATTR) === stamp && rendered) continue;

    removeRows(card);
    const row = buildRow(doc, entry, verdictIsCurrent);
    if (!row) {
      card.removeAttribute(STAMP_ATTR);
      continue;
    }
    placeRow(hostFor(card), row);
    // The stamp stays on the card itself — that is the element the scanner
    // hands back on the next pass.
    card.setAttribute(STAMP_ATTR, stamp);
    stats.decorated += 1;
  }

  return stats;
}

// --- the runner --------------------------------------------------------------

// Only job surfaces carry job lists, and this keeps the observer callback to a
// single string comparison everywhere else on LinkedIn.
function onJobSurface(): boolean {
  return location.pathname.startsWith("/jobs");
}

function isOwned(node: Node): boolean {
  const el = node instanceof Element ? node : node.parentElement;
  return Boolean(el?.closest(`[${OWNED_ATTR}]`));
}

// How often the open job is sampled into the session's `touched` set. Passes
// sample it too, but LinkedIn switches jobs by rewriting the URL from its own
// JavaScript, which our history hook (in the content script's isolated world)
// never sees — so a quick click-through could otherwise slip between passes.
// Clicks on cards are recorded directly as well (see observeDocuments).
const OPEN_JOB_POLL_MS = 400;
// The side panel hides counts older than five minutes, so an unchanged list
// still republishes its numbers now and then to stay current.
const STATS_REFRESH_MS = 60_000;

/** Starts decorating LinkedIn's job lists. Returns a function that stops it. */
export function startJobListDecoration(): () => void {
  let index: JobMemoryIndex | null = null;
  let settings: ListFilterSettings = DEFAULT_LIST_FILTERS;
  let scheduled = false;
  let stopped = false;
  let lastPassAt = 0;
  let lastStatsKey = "";
  let lastStatsAt = 0;
  let searchKey = searchKeyOf(location.href);
  let session = newListSession();
  const observed = new WeakSet<Document>();
  const cleanups: Array<() => void> = [];

  // A new search is a new list: nothing remembered about the old one applies.
  // Also marks the open job as touched, so it does not fold while in use.
  function syncSession(): boolean {
    const key = searchKeyOf(location.href);
    const changed = key !== searchKey;
    if (changed) {
      searchKey = key;
      session = newListSession();
      lastStatsKey = "";
    }
    const current = getJobIdFromUrl();
    if (current) session.touched.add(current);
    return changed;
  }

  // Tell the side panel what the last pass did, so a short list can say why it
  // is short. Only from a VISIBLE tab: a background tab decorating its own list
  // must not overwrite the numbers for the one the user is looking at.
  function publishStats(stats: DecorationStats | null): void {
    if (document.visibilityState !== "visible") return;
    const payload: ListFilterStats = {
      cards: stats?.scanned ?? 0,
      hiddenPromoted: stats?.hiddenPromoted ?? 0,
      hiddenOpened: stats?.hiddenOpened ?? 0,
      revealed: stats?.revealed ?? 0,
      languageSupported: stats?.languageSupported ?? true,
      language: stats?.language ?? "",
      at: Date.now(),
    };
    const key = [
      payload.cards,
      payload.hiddenPromoted,
      payload.hiddenOpened,
      payload.revealed,
      payload.languageSupported,
    ].join("|");
    // Unchanged numbers are only rewritten to keep a real list's counts fresh;
    // "no list here" is said once.
    const stale = payload.cards > 0 && payload.at - lastStatsAt >= STATS_REFRESH_MS;
    if (key === lastStatsKey && !stale) return;
    lastStatsKey = key;
    lastStatsAt = payload.at;
    setListFilterStats(payload).catch(() => {});
  }

  function pass(): void {
    scheduled = false;
    lastPassAt = Date.now();
    if (stopped || !index || !onJobSurface()) return;
    if (!extensionAlive()) {
      stop();
      return;
    }
    try {
      syncSession();
      const docs = candidateDocuments();
      observeDocuments(docs);
      const stats = decorateDocuments(docs, index, {
        settings,
        session,
        currentJobId: getJobIdFromUrl(),
        onReveal: (jobId) => {
          session.revealed.add(jobId);
          schedulePass();
        },
      });
      publishStats(stats);
      if (stats.truncated) schedulePass();
    } catch (err) {
      // Never let a decoration bug break the page the user is actually trying
      // to use.
      // eslint-disable-next-line no-console
      console.debug("[canvasjob] Could not decorate job cards", err);
    }
  }

  function schedulePass(): void {
    if (stopped || scheduled || !onJobSurface()) return;
    scheduled = true;
    const wait = Math.max(0, PASS_THROTTLE_MS - (Date.now() - lastPassAt));
    setTimeout(() => {
      // Ride the frame so a burst of LinkedIn re-renders collapses into one
      // read/write cycle rather than one per mutation. A BACKGROUND tab never
      // runs rAF, though, so a backstop timer runs the pass anyway: without it
      // `scheduled` would stay true forever and every later pass — including
      // the one after the user finally switches to the tab — would be dropped.
      // Opening a job list with cmd-click is enough to hit this.
      let ran = false;
      const run = () => {
        if (ran) return;
        ran = true;
        pass();
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
      setTimeout(run, HIDDEN_TAB_BACKSTOP_MS);
    }, wait);
  }

  // A click on a job card is the user opening that job. Recorded straight
  // away, so it stays full-size when they move on even if they click through
  // faster than the URL is sampled. Clicks on our own chips and rows are not
  // openings.
  function onClick(event: Event): void {
    const target = event.target as Node | null;
    if (!target || target.nodeType !== 1) return;
    const el = target as Element;
    if (el.closest(`[${OWNED_ATTR}]`)) return;
    const jobId = jobIdAt(el);
    if (jobId) session.touched.add(jobId);
  }

  function observeDocuments(docs: Document[]): void {
    for (const doc of docs) {
      if (observed.has(doc) || !doc.body) continue;
      observed.add(doc);
      const observer = new MutationObserver((mutations) => {
        if (!onJobSurface()) return;
        // Our own row insertions mutate the card, which would otherwise queue
        // another pass forever. The next pass is a no-op anyway (the stamp
        // matches), but skipping self-inflicted mutations keeps it to zero.
        if (mutations.every((m) => isOwned(m.target))) return;
        schedulePass();
      });
      observer.observe(doc.body, { childList: true, subtree: true });
      doc.addEventListener("click", onClick, true);
      cleanups.push(() => {
        observer.disconnect();
        doc.removeEventListener("click", onClick, true);
      });
    }
  }

  void (async () => {
    [index, settings] = await Promise.all([readJobMemory(), getListFilters()]);
    schedulePass();
  })();

  function onStorageChanged(changes: Record<string, chrome.storage.StorageChange>, areaName: string): void {
    if (areaName !== "local") return;
    let dirty = false;

    if (JOB_MEMORY_KEY in changes) {
      const next = changes[JOB_MEMORY_KEY].newValue as JobMemoryIndex | undefined;
      index = next ?? { version: 1, activeFiltersSig: null, jobs: {} };
      dirty = true;
    }

    if (LIST_FILTERS_KEY in changes) {
      const next = changes[LIST_FILTERS_KEY].newValue as Partial<ListFilterSettings> | undefined;
      settings = { ...DEFAULT_LIST_FILTERS, ...(next ?? {}) };
      // Pressing a switch is a fresh look at the list: everything that matches
      // folds now, including jobs opened earlier in this search and cards
      // unfolded by hand. Only the open job is spared (the next pass marks it
      // touched again). Anything less makes the switch look broken.
      session = newListSession();
      // The counts must be republished even when they come out identical — the
      // panel needs to hear that this pass ran under the new setting.
      lastStatsKey = "";
      dirty = true;
    }

    if (dirty) schedulePass();
  }
  chrome.storage.onChanged.addListener(onStorageChanged);

  // "Show" / "Hide again" in the side panel's strip. Sent to the active tab
  // only, so it applies to the list the user is looking at.
  function onMessage(message: ExtensionMessage): boolean {
    if (message.type !== "LIST_FILTER_REVEAL") return false;
    syncSession();
    session.revealAll = message.reveal;
    if (!message.reveal) session.revealed.clear();
    lastStatsKey = "";
    schedulePass();
    return false;
  }
  chrome.runtime.onMessage.addListener(onMessage);

  // The content script dispatches this on every SPA navigation it can see
  // (see the history hook in content/index.ts), which is how we catch a move
  // from the feed into the jobs section.
  function onLocationChange(): void {
    syncSession();
    schedulePass();
  }
  window.addEventListener("locationchange", onLocationChange);

  const openJobPoll = setInterval(() => {
    if (onJobSurface() && syncSession()) schedulePass();
  }, OPEN_JOB_POLL_MS);
  const sweep = setInterval(() => {
    if (!extensionAlive()) {
      stop();
      return;
    }
    // Off the jobs pages there is no list: say so once, so the panel stops
    // quoting counts for a page the user has left.
    if (!onJobSurface()) {
      publishStats(null);
      return;
    }
    schedulePass();
  }, SWEEP_MS);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(openJobPoll);
    clearInterval(sweep);
    window.removeEventListener("locationchange", onLocationChange);
    for (const cleanup of cleanups.splice(0)) cleanup();
    // Both throw once the extension context is gone; there is nothing left to
    // unhook then anyway.
    try {
      chrome.storage.onChanged.removeListener(onStorageChanged);
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // extension context invalidated
    }
  }

  return stop;
}
