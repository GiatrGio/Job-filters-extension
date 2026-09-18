/**
 * Hiding promoted and already-opened jobs from LinkedIn's results list.
 *
 * The fixtures here are the real markup, copied off both live results pages on
 * 2026-09-18, because every rule in this feature exists to survive something
 * specific about it:
 *   - the label is its own leaf element, and the card's textContent runs words
 *     together ("…work hereViewed · Posted"), so matching card text is wrong in
 *     both directions;
 *   - the two UIs put the label in completely different places;
 *   - a hidden card must collapse, never disappear, because removing cards from
 *     a virtualised list leaves a blank page (measured, see decorate.ts).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { decorateDocuments } from "@/content/decorate";
import { readCardSignals, uiLanguage, isLanguageSupported } from "@/lib/linkedin/list/signals";
import { scanJobCards } from "@/lib/linkedin/list/registry";
import { ListFilterPanel } from "@/sidepanel/components/ListFilterControls";
import type { JobMemoryEntry, JobMemoryIndex, ListFilterStats } from "@/shared/types";

const SIG = "active-sig";

// /jobs/search/ — semantic-ish classes, labels as their own <li> in a footer
// list. "Promoted" sits inside a <span dir="ltr">; "Viewed" is the <li> itself.
function oldUiCard(
  jobId: string,
  title: string,
  { promoted = false, viewed = false } = {},
): string {
  const footer = [
    viewed
      ? '<li class="job-card-container__footer-item job-card-container__footer-job-state t-bold">Viewed</li>'
      : "",
    promoted
      ? '<li class="job-card-container__footer-item inline-flex"><span dir="ltr">Promoted</span></li>'
      : "",
    '<li class="job-card-container__footer-item">Easy Apply</li>',
  ].join("");
  return `
    <li data-occludable-job-id="${jobId}">
      <div data-job-id="${jobId}" class="card">
        <a href="/jobs/view/${jobId}/"><strong>${title}</strong></a>
        <span>Ocado Group</span><span>Hatfield (On-site)</span>
        <ul class="job-card-list__footer-wrapper">${footer}</ul>
      </div>
    </li>`;
}

// /jobs/search-results/ — every class hashed, and the metadata line is a run of
// leaf elements: "8 company alumni work here", "Viewed", "·", "Posted 2 weeks
// ago". Note there is no whitespace between them in textContent.
function newUiCard(jobId: string, title: string, { viewed = false } = {}): string {
  return `
    <div componentkey="job-card-component-ref-${jobId}" class="_5a567015">
      <div role="link" class="_3d404d2d">${title}</div>
      <span class="_0c92ab2c">Spotify</span><span class="d770a21d">London</span>
      <div class="edbd809c"><p class="_531910c6">8 company alumni work here</p>${
        viewed ? '<p class="_531910c6">Viewed</p><span class="d4">·</span>' : ""
      }<p class="_531910c6">Posted 2 weeks ago</p></div>
    </div>`;
}

function memory(entries: Record<string, JobMemoryEntry>): JobMemoryIndex {
  return { version: 1, activeFiltersSig: SIG, jobs: entries };
}

function openedEntry(overrides: Partial<JobMemoryEntry> = {}): JobMemoryEntry {
  return {
    firstSeenAt: Date.parse("2026-09-06T10:00:00Z"),
    lastSeenAt: Date.parse("2026-09-12T10:00:00Z"),
    visits: 2,
    title: "Warehouse Operative",
    ...overrides,
  };
}

function cardEl(jobId: string): HTMLElement {
  const el =
    document.querySelector<HTMLElement>(`[data-occludable-job-id="${jobId}"]`) ??
    document.querySelector<HTMLElement>(`[componentkey="job-card-component-ref-${jobId}"]`);
  if (!el) throw new Error(`no card for ${jobId}`);
  return el;
}

function stubText(jobId: string): string {
  return cardEl(jobId).querySelector("[data-canvasjob-stub]")?.textContent ?? "";
}

function isCollapsed(jobId: string): boolean {
  return cardEl(jobId).hasAttribute("data-canvasjob-collapsed");
}

const ALL_ON = { hidePromoted: true, hideOpened: true };

beforeEach(() => {
  document.body.innerHTML = "";
  document.documentElement.setAttribute("lang", "en");
});

describe("reading LinkedIn's own labels off a card", () => {
  it("finds Promoted and Viewed in the old UI's footer list", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
      viewed: true,
    })}</ul>`;

    expect(readCardSignals(cardEl("4461649362"), "en")).toEqual({ promoted: true, viewed: true });
  });

  it("finds Viewed in the new UI, where it is one leaf of a run-on metadata line", () => {
    document.body.innerHTML = newUiCard("4443513173", "Engineering Manager", { viewed: true });
    const card = cardEl("4443513173");

    // The hazard this rule exists for: the card's own text has no boundary
    // before the label, so any text-level match is unreliable.
    expect(card.textContent).toContain("work hereViewed");
    expect(/\bViewed\b/.test(card.textContent ?? "")).toBe(false);

    expect(readCardSignals(card, "en")).toEqual({ promoted: false, viewed: true });
  });

  it("does not fire on a job title that merely contains the word", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4458950812", "Promotions Manager, Viewed Media")}</ul>`;

    expect(readCardSignals(cardEl("4458950812"), "en")).toEqual({ promoted: false, viewed: false });
  });

  it("reads nothing at all in a language we have no lexicon for", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4448971911", "Magazijnmedewerker", {
      promoted: true,
    })}</ul>`;

    expect(isLanguageSupported("nl")).toBe(false);
    expect(readCardSignals(cardEl("4448971911"), "nl")).toEqual({ promoted: false, viewed: false });
  });

  it("ignores our own injected text, so a stub cannot re-trigger itself", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4447509213", "Warehouse Operative")}</ul>`;
    const ours = document.createElement("div");
    ours.setAttribute("data-canvasjob", "stub");
    ours.innerHTML = "<span>Promoted</span>";
    cardEl("4447509213").appendChild(ours);

    expect(readCardSignals(cardEl("4447509213"), "en")).toEqual({ promoted: false, viewed: false });
  });

  it("takes the UI language from the document, primary subtag only", () => {
    document.documentElement.setAttribute("lang", "en-US");
    expect(uiLanguage(document)).toBe("en");
  });
});

describe("collapsing a hidden card", () => {
  it("switches off LinkedIn's content and leaves one clickable line", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;

    const stats = decorateDocuments([document], memory({}), { settings: ALL_ON });

    expect(stats.hiddenPromoted).toBe(1);
    expect(isCollapsed("4461649362")).toBe(true);
    // LinkedIn's own child is switched off, not removed — the card keeps its
    // place in the list, which is what stops the virtualiser blanking out.
    const own = cardEl("4461649362").querySelector<HTMLElement>(".card");
    expect(own?.style.display).toBe("none");
    expect(own?.isConnected).toBe(true);
    expect(stubText("4461649362")).toContain("Promoted");
    expect(stubText("4461649362")).toContain("Show");
  });

  it("names the job in the stub when we remember it", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative")}</ul>`;

    decorateDocuments([document], memory({ "4461649362": openedEntry() }), { settings: ALL_ON });

    expect(isCollapsed("4461649362")).toBe(true);
    expect(stubText("4461649362")).toContain("Warehouse Operative");
  });

  it("puts the card back exactly as LinkedIn had it when the filter goes off", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    // LinkedIn's own inline display, which we must hand back rather than clear.
    const own = cardEl("4461649362").querySelector<HTMLElement>(".card");
    own!.style.display = "flex";

    decorateDocuments([document], memory({}), { settings: ALL_ON });
    expect(own!.style.display).toBe("none");

    const stats = decorateDocuments([document], memory({}), {
      settings: { hidePromoted: false, hideOpened: false },
    });

    expect(isCollapsed("4461649362")).toBe(false);
    expect(own!.style.display).toBe("flex");
    expect(cardEl("4461649362").querySelector("[data-canvasjob-stub]")).toBeNull();
    expect(stats.cleared).toBe(1);
  });

  it("re-hides a child LinkedIn re-rendered into a collapsed card", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    decorateDocuments([document], memory({}), { settings: ALL_ON });

    // LinkedIn swaps the card's content while it stays collapsed.
    const fresh = document.createElement("div");
    fresh.className = "card";
    fresh.textContent = "Warehouse Operative";
    cardEl("4461649362").appendChild(fresh);
    decorateDocuments([document], memory({}), { settings: ALL_ON });

    expect(fresh.style.display).toBe("none");
  });

  it("shows no badges on a collapsed card", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    const entry = openedEntry({
      verdict: { sig: SIG, passed: 3, failed: 0, unknown: 0, total: 3, at: Date.now() },
      fit: 4,
    });

    decorateDocuments([document], memory({ "4461649362": entry }), { settings: ALL_ON });

    expect(isCollapsed("4461649362")).toBe(true);
    expect(cardEl("4461649362").querySelector("[data-canvasjob-badges]")).toBeNull();
  });
});

describe("what must never be collapsed", () => {
  it("leaves the job the user currently has open alone", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;

    const stats = decorateDocuments([document], memory({}), {
      settings: ALL_ON,
      currentJobId: "4461649362",
    });

    expect(isCollapsed("4461649362")).toBe(false);
    expect(stats.hiddenPromoted).toBe(0);
  });

  it("leaves the job-details pane alone, however it is labelled", () => {
    // A pane, not a list item: cards-v1's ancestor walk is the only strategy
    // that reaches it, and that is exactly the source we refuse to collapse.
    document.body.innerHTML = `
      <main>
        <div class="details">
          <div class="header">
            <a href="/jobs/view/4435435764/"><h1>Warehouse Operative</h1></a>
            <span>Ocado Group</span>
            <ul class="job-card-list__footer-wrapper">
              <li class="job-card-container__footer-item"><span dir="ltr">Promoted</span></li>
            </ul>
            <p>About the role, which runs on for a while so the walk has somewhere to stop.</p>
          </div>
        </div>
      </main>`;

    const source = scanJobCards(document).cards[0]?.source;
    expect(source).toBe("cards-v1:ancestor-walk");

    decorateDocuments([document], memory({}), { settings: ALL_ON });

    expect(document.querySelector("[data-canvasjob-collapsed]")).toBeNull();
    expect(document.querySelector("[data-canvasjob-stub]")).toBeNull();
  });

  it("keeps a card the user pulled back out of its stub", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;

    const stats = decorateDocuments([document], memory({}), {
      settings: ALL_ON,
      revealed: new Set(["4461649362"]),
    });

    expect(isCollapsed("4461649362")).toBe(false);
    expect(stats.hiddenPromoted).toBe(0);
  });
});

describe("which jobs count as already opened", () => {
  it("uses our own visit record, with no LinkedIn label and an unreadable language", () => {
    // The point of preferring our memory: it is the half of this feature that
    // keeps working when LinkedIn renames things or the member is not on English.
    document.documentElement.setAttribute("lang", "nl");
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Magazijnmedewerker")}</ul>`;

    const stats = decorateDocuments([document], memory({ "4461649362": openedEntry() }), {
      settings: { hidePromoted: true, hideOpened: true },
    });

    expect(stats.languageSupported).toBe(false);
    expect(stats.hiddenOpened).toBe(1);
    expect(isCollapsed("4461649362")).toBe(true);
  });

  it("also takes LinkedIn's Viewed label, for jobs opened before we existed", () => {
    document.body.innerHTML = newUiCard("4443513173", "Engineering Manager", { viewed: true });

    const stats = decorateDocuments([document], memory({}), { settings: ALL_ON });

    expect(stats.hiddenOpened).toBe(1);
    expect(isCollapsed("4443513173")).toBe(true);
  });

  it("counts a promoted card as promoted even when it was also opened", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
      viewed: true,
    })}</ul>`;

    const stats = decorateDocuments([document], memory({ "4461649362": openedEntry() }), {
      settings: ALL_ON,
    });

    expect(stats.hiddenPromoted).toBe(1);
    expect(stats.hiddenOpened).toBe(0);
    expect(stubText("4461649362")).toContain("Promoted");
  });

  it("hides nothing while both switches are off", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
      viewed: true,
    })}</ul>`;

    const stats = decorateDocuments([document], memory({ "4461649362": openedEntry() }));

    expect(stats.hiddenPromoted + stats.hiddenOpened).toBe(0);
    expect(isCollapsed("4461649362")).toBe(false);
  });
});

describe("the counts the side panel shows", () => {
  let container: HTMLDivElement;
  let root: Root;

  function stats(overrides: Partial<ListFilterStats> = {}): ListFilterStats {
    return {
      cards: 25,
      hiddenPromoted: 11,
      hiddenOpened: 3,
      languageSupported: true,
      language: "en",
      at: Date.now(),
      ...overrides,
    };
  }

  async function render(props: Parameters<typeof ListFilterPanel>[0]): Promise<string> {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ListFilterPanel, props));
    });
    const html = container.innerHTML;
    await act(async () => root.unmount());
    container.remove();
    return html;
  }

  const noop = () => {};
  const base = { onToggle: noop, onShowAll: noop };

  it("says how much of the list is hidden, so a short list is not a bug report", async () => {
    const html = await render({ ...base, settings: ALL_ON, stats: stats() });

    expect(html).toContain("14 of 25 hidden");
    expect(html).toContain("Show everything");
  });

  it("stays out of the way when there is no list and nothing is hidden", async () => {
    const html = await render({
      ...base,
      settings: { hidePromoted: false, hideOpened: false },
      stats: null,
    });

    expect(html).toBe("");
  });

  it("disables only the promoted switch when the labels are unreadable", async () => {
    // "Jobs I've opened" still works here — it comes from our own memory.
    const html = await render({
      ...base,
      settings: ALL_ON,
      stats: stats({ languageSupported: false, language: "nl", hiddenPromoted: 0 }),
    });

    expect(html).toContain("Needs LinkedIn set to English");
    expect(html).toContain("disabled");
  });
});
