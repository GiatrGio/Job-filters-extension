// Reading LinkedIn's own labels off a job card — "Promoted" and "Viewed".
//
// These drive the hide-from-the-list feature. Two rules, both earned against
// the live pages on 2026-09-18:
//
//   1. NEVER match against the card's textContent. It concatenates adjacent
//      elements with no separator, so a real card reads
//      "…alumni work hereViewed · Posted 2 weeks ago". A \bViewed\b regex
//      misses that (no word boundary), and a plain substring test would hide a
//      job titled "Promotions Manager". The label is always its own LEAF
//      element, on both results UIs, so we match a leaf's whole trimmed text:
//        /jobs/search/         <li class="…footer-job-state">Viewed</li>
//                              <li class="…footer-item"><span>Promoted</span></li>
//        /jobs/search-results/ <p class="…">Viewed</p>
//      That is an exact match against a short string, which cannot false-fire
//      on a job title or a company name.
//
//   2. The labels are TRANSLATED per member, and a wrong guess here hides the
//      wrong jobs. So the lexicon is explicit and we fail CLOSED: a UI language
//      we have no entry for reports no signals at all, and the side panel says
//      so rather than silently doing nothing. Adding a language is one verified
//      line below — do not add one from memory, read it off the live page.
//
// Known gap (measured, not assumed): /jobs/search-results/ does not label
// promoted jobs on the card at all. The same query that returned 7 of 7
// "Promoted" on /jobs/search/ returned 0 of 25 there, and a second unrelated
// search did too; the phrase only appears as "Promoted by hirer" in the job
// details pane. So `promoted` is always false on that UI — correctly, since
// there is nothing on the card that says otherwise.

import { DECORATION_ATTR } from "./types";

export interface JobCardSignals {
  promoted: boolean;
  viewed: boolean;
}

export const NO_SIGNALS: JobCardSignals = { promoted: false, viewed: false };

// A label is one or two words. Anything longer is a sentence, and skipping it
// early keeps the scan to a couple of string comparisons per leaf.
const MAX_LABEL_CHARS = 40;

// Verified against the live DOM, per language. English only for now: every
// entry here has to be read off a real LinkedIn page in that locale, because
// hiding the wrong cards is worse than hiding none.
const LEXICON: Record<string, { promoted: string[]; viewed: string[] }> = {
  en: { promoted: ["Promoted"], viewed: ["Viewed"] },
};

/** LinkedIn's UI language, as the page declares it. "en-US" → "en". */
export function uiLanguage(doc: Document): string {
  const raw = doc.documentElement?.getAttribute("lang") ?? "";
  return raw.split("-")[0]?.trim().toLowerCase() ?? "";
}

/** Whether we have a verified label lexicon for this UI language. */
export function isLanguageSupported(language: string): boolean {
  return Object.prototype.hasOwnProperty.call(LEXICON, language);
}

/**
 * Which of LinkedIn's labels this card carries. Returns nothing at all for a
 * language we cannot read — see rule 2 above.
 */
export function readCardSignals(card: HTMLElement, language: string): JobCardSignals {
  const words = LEXICON[language];
  if (!words) return NO_SIGNALS;

  // Our own injected nodes live inside the card. Their text must not be read
  // as LinkedIn's — the collapsed-card stub literally says "Promoted". There
  // are at most a couple of them, so `contains` is cheaper than a `closest`
  // walk from every leaf.
  const ours = Array.from(card.querySelectorAll<HTMLElement>(`[${DECORATION_ATTR}]`));

  let promoted = false;
  let viewed = false;

  for (const el of Array.from(card.querySelectorAll<HTMLElement>("*"))) {
    // Only leaves carry a label; an element with children holds the metadata
    // line as a whole ("Viewed · Posted 2 weeks ago"), which matches nothing.
    if (el.children.length > 0) continue;
    const text = (el.textContent ?? "").trim();
    if (!text || text.length > MAX_LABEL_CHARS) continue;

    const isPromoted = words.promoted.includes(text);
    const isViewed = words.viewed.includes(text);
    if (!isPromoted && !isViewed) continue;
    // Only now is the ancestor check worth paying for: it runs on the handful
    // of leaves that actually read as a label, not on every node in the card.
    if (ours.some((node) => node === el || node.contains(el))) continue;

    if (isPromoted) promoted = true;
    if (isViewed) viewed = true;
    if (promoted && viewed) break;
  }

  return { promoted, viewed };
}
