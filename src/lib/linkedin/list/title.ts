// A job card's title, for the folded row of a job we have no memory of (most
// promoted jobs, and jobs LinkedIn marks "Viewed" that were opened before the
// extension was installed). Two strategies, one per results UI:
//
//   /jobs/search/          The title is the card's /jobs/view/ link: its
//                          <strong>, else the link's accessible name.
//   /jobs/search-results/  The cards have no links at all. The visible title
//                          is an aria-hidden element with text of its own; it
//                          duplicates a screen-reader copy that is sometimes
//                          empty and sometimes reads "<title> (Verified job)".
//                          On 25 live cards (2026-09-25) the first aria-hidden
//                          element with text of its own was the title every
//                          time. Class names there are hashed, so this is the
//                          stable hook. (Taking the card's first line of text
//                          instead gave the company on some cards.)

import { DECORATION_ATTR } from "./types";

// Past this the text is not a title (or a whole card was read by mistake).
const MAX_TITLE = 120;

function clean(text: string | null | undefined): string | null {
  const value = (text ?? "").replace(/\s+/g, " ").trim();
  return value && value.length <= MAX_TITLE ? value : null;
}

function ownText(el: Element): string {
  return Array.from(el.childNodes)
    .filter((node) => node.nodeType === 3)
    .map((node) => node.textContent ?? "")
    .join("");
}

export function cardTitle(card: Element): string | null {
  const ours = `[${DECORATION_ATTR}]`;

  for (const link of Array.from(card.querySelectorAll('a[href*="/jobs/view/"]'))) {
    if (link.closest(ours)) continue;
    const title =
      clean(link.querySelector("strong")?.textContent) ??
      clean(link.getAttribute("aria-label")) ??
      clean(link.textContent);
    if (title) return title;
  }

  for (const el of Array.from(card.querySelectorAll('[aria-hidden="true"]'))) {
    if (el.closest(ours)) continue;
    const title = clean(ownText(el));
    if (title) return title;
  }

  return null;
}
