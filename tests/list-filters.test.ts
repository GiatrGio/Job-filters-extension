/**
 * Hiding promoted and already-opened jobs from LinkedIn's results list.
 *
 * The card fixtures here are the real markup, copied off both live results
 * pages on 2026-09-18, because every rule in this feature exists to survive
 * something specific about it:
 *   - the label is its own leaf element, and the card's textContent runs words
 *     together ("…work hereViewed · Posted"), so matching card text is wrong in
 *     both directions;
 *   - the two UIs put the label in completely different places;
 *   - a hidden card must fold, never disappear, because removing cards from a
 *     virtualised list leaves a blank page (measured, see decorate.ts).
 *
 * Revised 2026-09-25 (the 0.5.1 release was pulled for looking buggy): the
 * "per search" rules below are what stop the list jumping while the user works
 * through it, and the folded row now carries the card's chips.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { decorateDocuments, newListSession, searchKeyOf } from "@/content/decorate";
import { readCardSignals, uiLanguage, isLanguageSupported } from "@/lib/linkedin/list/signals";
import { jobIdAt, scanJobCards } from "@/lib/linkedin/list/registry";
import { ListFilterStrip } from "@/sidepanel/components/ListFilterControls";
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

// The job-details pane beside the list: a header that links to its own job,
// with no id attribute on it — only cards-v1's ancestor walk reaches it.
function detailsPane(jobId: string, title: string): string {
  return `
    <main class="pane">
      <div class="details">
        <div class="header">
          <a href="/jobs/view/${jobId}/"><h1>${title}</h1></a>
          <span>Ocado Group</span>
          <button>Easy Apply</button>
          <p>About the role, which runs on for a while so the walk has somewhere to stop.</p>
        </div>
      </div>
    </main>`;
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

// A remembered verdict, match and tracker status — everything a card shows.
function evaluatedEntry(overrides: Partial<JobMemoryEntry> = {}): JobMemoryEntry {
  return openedEntry({
    verdict: {
      sig: SIG,
      passed: 1,
      failed: 1,
      unknown: 1,
      total: 3,
      at: Date.parse("2026-09-12T10:00:00Z"),
      lines: [{ filter: "Must be fully remote", pass: false, evidence: "On-site in Hatfield." }],
    },
    fit: 3,
    ...overrides,
  });
}

function cardEl(jobId: string): HTMLElement {
  const el =
    document.querySelector<HTMLElement>(`[data-occludable-job-id="${jobId}"]`) ??
    document.querySelector<HTMLElement>(`[componentkey="job-card-component-ref-${jobId}"]`);
  if (!el) throw new Error(`no card for ${jobId}`);
  return el;
}

function stubOf(jobId: string): HTMLElement | null {
  return cardEl(jobId).querySelector<HTMLElement>("[data-canvasjob-stub]");
}

function stubText(jobId: string): string {
  return stubOf(jobId)?.textContent ?? "";
}

function isCollapsed(jobId: string): boolean {
  return cardEl(jobId).hasAttribute("data-canvasjob-collapsed");
}

// LinkedIn adds the "Viewed" label the moment the user clicks a card.
function markViewed(jobId: string): void {
  const footer = cardEl(jobId).querySelector(".job-card-list__footer-wrapper");
  const li = document.createElement("li");
  li.textContent = "Viewed";
  footer!.prepend(li);
}

const ALL_ON = { hidePromoted: true, hideOpened: true };
const OPENED_ONLY = { hidePromoted: false, hideOpened: true };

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

  it("ignores our own injected text, so a folded row cannot re-trigger itself", () => {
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

describe("folding a hidden card", () => {
  it("switches off LinkedIn's content and leaves one row", () => {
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

  it("names a job we have never seen from the card's own title link", () => {
    // Most promoted rows are jobs the user never opened, so memory has no title.
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Platform Engineer", {
      promoted: true,
    })}</ul>`;

    decorateDocuments([document], memory({}), { settings: ALL_ON });

    expect(stubText("4461649362")).toContain("Platform Engineer");
  });

  it("names the job from memory when we remember it", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Card title")}</ul>`;

    decorateDocuments([document], memory({ "4461649362": openedEntry() }), { settings: ALL_ON });

    expect(isCollapsed("4461649362")).toBe(true);
    expect(stubText("4461649362")).toContain("Warehouse Operative");
  });

  it("carries the same chips as the full card: filters, match and tracker status", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    const entry = evaluatedEntry({
      tracker: { status: "applied", appliedAt: "2026-09-20T10:00:00Z" },
    });

    decorateDocuments([document], memory({ "4461649362": entry }), { settings: ALL_ON });

    const text = stubText("4461649362");
    expect(text).toContain("1 of 3 filters");
    expect(text).toContain("Match 3/5");
    expect(text).toContain("Applied");
    // One place for the chips: the full-size badge row lives inside LinkedIn's
    // hidden content and must not linger there.
    expect(cardEl("4461649362").querySelector("[data-canvasjob-badges]")).toBeNull();
  });

  it("leaves a stale verdict off the folded row, like it does on a full card", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    const entry = evaluatedEntry();
    entry.verdict!.sig = "filters-before-an-edit";

    decorateDocuments([document], memory({ "4461649362": entry }), { settings: ALL_ON });

    expect(stubText("4461649362")).not.toContain("filters");
    expect(stubText("4461649362")).not.toContain("Match");
  });

  it("unfolds when the row is clicked, but not when the verdict chip is", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    const onReveal = vi.fn();

    decorateDocuments([document], memory({ "4461649362": evaluatedEntry() }), {
      settings: ALL_ON,
      onReveal,
    });

    // The verdict chip opens the evidence instead.
    const chip = Array.from(stubOf("4461649362")!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("1 of 3 filters"),
    );
    chip!.click();
    expect(onReveal).not.toHaveBeenCalled();

    const show = Array.from(stubOf("4461649362")!.querySelectorAll("button")).find(
      (b) => b.textContent === "Show",
    );
    show!.click();
    expect(onReveal).toHaveBeenCalledWith("4461649362");
  });

  it("puts the card back exactly as LinkedIn had it when the switch goes off", () => {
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
    expect(stubOf("4461649362")).toBeNull();
    expect(stats.cleared).toBe(1);
  });

  it("re-hides a child LinkedIn re-rendered into a folded card", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    decorateDocuments([document], memory({}), { settings: ALL_ON });

    // LinkedIn swaps the card's content while it stays folded.
    const fresh = document.createElement("div");
    fresh.className = "card";
    fresh.textContent = "Warehouse Operative";
    cardEl("4461649362").appendChild(fresh);
    decorateDocuments([document], memory({}), { settings: ALL_ON });

    expect(fresh.style.display).toBe("none");
  });
});

describe("the open job's details pane", () => {
  it("shows no chips, while the job's card in the list keeps them", () => {
    // Point 3 of the 2026-09-25 revision: the side panel already shows this
    // job's verdict and match, so repeating them next to Easy Apply is noise.
    document.body.innerHTML = `
      <ul>${oldUiCard("4435435764", "Warehouse Operative")}${oldUiCard("4403602807", "Picker")}</ul>
      ${detailsPane("4435435764", "Warehouse Operative")}`;
    const index = memory({ "4435435764": evaluatedEntry() });

    const pane = scanJobCards(document).cards.find((c) => c.card.matches("main, main *"));
    expect(pane?.source).toBe("cards-v1:ancestor-walk");

    decorateDocuments([document], index, { currentJobId: "4435435764" });

    expect(document.querySelector("main [data-canvasjob-badges]")).toBeNull();
    // Stripping the list card on click would shift the list under the cursor.
    expect(cardEl("4435435764").querySelector("[data-canvasjob-badges]")).not.toBeNull();
  });

  it("never puts chips in the Easy Apply button", () => {
    // Live, 2026-09-25: the classic pane's Easy Apply button carries the job's
    // `data-job-id`, so it was taken for a card and the chips were drawn inside
    // it. A control is never a card, and the open job is only badged in the list.
    const easyApply = (id: string) =>
      `<div class="pane"><h1>Business Development Manager</h1>
         <button data-job-id="${id}" data-live-test-job-apply-button=""><span>Easy Apply</span></button>
         <button data-job-id="${id}">Save</button></div>`;
    document.body.innerHTML = `
      <ul>${oldUiCard("4469173217", "Business Development Manager")}${oldUiCard("4403602807", "Picker")}</ul>
      ${easyApply("4469173217")}`;
    const index = memory({ "4469173217": evaluatedEntry() });

    expect(scanJobCards(document).cards.some((c) => c.card.tagName === "BUTTON")).toBe(false);

    decorateDocuments([document], index, { currentJobId: "4469173217" });
    expect(document.querySelector("button [data-canvasjob-badges]")).toBeNull();
    expect(cardEl("4469173217").querySelector("[data-canvasjob-badges]")).not.toBeNull();

    // Nor for a job that is not the open one.
    decorateDocuments([document], index, { currentJobId: "4403602807" });
    expect(document.querySelector("button [data-canvasjob-badges]")).toBeNull();
  });

  it("drops chips already there when the job becomes the open one", () => {
    document.body.innerHTML = `
      <ul>${oldUiCard("4435435764", "Warehouse Operative")}${oldUiCard("4403602807", "Picker")}</ul>
      ${detailsPane("4435435764", "Warehouse Operative")}`;
    const index = memory({ "4435435764": evaluatedEntry() });

    decorateDocuments([document], index, { currentJobId: "4403602807" });
    expect(document.querySelector("main [data-canvasjob-badges]")).not.toBeNull();

    decorateDocuments([document], index, { currentJobId: "4435435764" });
    expect(document.querySelector("main [data-canvasjob-badges]")).toBeNull();
  });
});

describe("what must never be folded", () => {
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
    // that reaches it, and that is exactly the source we refuse to fold.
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

  it("keeps a card the user pulled back out of its row", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}</ul>`;
    const session = newListSession();
    session.revealed.add("4461649362");

    const stats = decorateDocuments([document], memory({}), { settings: ALL_ON, session });

    expect(isCollapsed("4461649362")).toBe(false);
    expect(stats.hiddenPromoted).toBe(0);
    expect(stats.revealed).toBe(1);
  });

  it("unfolds everything after Show in the side panel, and counts it", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", {
      promoted: true,
    })}${oldUiCard("4403602807", "Picker")}</ul>`;
    const session = newListSession();
    const index = memory({ "4403602807": openedEntry() });

    decorateDocuments([document], index, { settings: ALL_ON, session });
    expect(isCollapsed("4461649362") && isCollapsed("4403602807")).toBe(true);

    session.revealAll = true;
    const stats = decorateDocuments([document], index, { settings: ALL_ON, session });

    expect(isCollapsed("4461649362") || isCollapsed("4403602807")).toBe(false);
    expect(stats.hiddenPromoted + stats.hiddenOpened).toBe(0);
    expect(stats.revealed).toBe(2);
  });
});

describe("working through a list does not make it jump", () => {
  // The bug that got 0.5.1 pulled: each job folded as soon as the user moved
  // on from it, shifting every card below it up by ~100px.

  it("never folds a job that was open earlier in this search", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative")}${oldUiCard(
      "4403602807",
      "Picker",
    )}</ul>`;
    const session = newListSession();

    // The user opens the first job…
    decorateDocuments([document], memory({}), {
      settings: OPENED_ONLY,
      session,
      currentJobId: "4461649362",
    });
    // …LinkedIn labels it Viewed, the dwell gate records the visit…
    markViewed("4461649362");
    const later = memory({ "4461649362": openedEntry() });
    // …and the user moves on to the next one.
    decorateDocuments([document], later, { settings: OPENED_ONLY, session, currentJobId: "4403602807" });

    expect(isCollapsed("4461649362")).toBe(false);
  });

  it("folds a job whose Viewed label arrives after its card", () => {
    // Live, 2026-09-25: a card first seen before LinkedIn drew its "Viewed"
    // label stayed full-size for good under the old "decide at first sight"
    // rule. "Opened" is read live now.
    document.body.innerHTML = `<ul>${oldUiCard("4470947770", "Founding Forward Deployed Engineer")}</ul>`;
    const session = newListSession();

    decorateDocuments([document], memory({}), { settings: OPENED_ONLY, session });
    expect(isCollapsed("4470947770")).toBe(false);

    markViewed("4470947770");
    decorateDocuments([document], memory({}), { settings: OPENED_ONLY, session });
    expect(isCollapsed("4470947770")).toBe(true);
  });

  it("folds everything opened, bar the open job, when a switch is pressed", () => {
    // Pressing a switch starts a fresh session (see the runner). The jobs the
    // user worked through earlier in the search fold at once — the switch has
    // to visibly do something — but the posting they are reading does not.
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative")}${oldUiCard(
      "4403602807",
      "Picker",
    )}</ul>`;
    const browsing = newListSession();
    const off = { hidePromoted: false, hideOpened: false };
    decorateDocuments([document], memory({}), { settings: off, session: browsing, currentJobId: "4461649362" });
    decorateDocuments([document], memory({}), { settings: off, session: browsing, currentJobId: "4403602807" });
    markViewed("4461649362");
    markViewed("4403602807");

    const afterToggle = newListSession();
    decorateDocuments([document], memory({}), {
      settings: OPENED_ONLY,
      session: afterToggle,
      currentJobId: "4403602807",
    });

    expect(isCollapsed("4461649362")).toBe(true);
    expect(isCollapsed("4403602807")).toBe(false);
  });

  it("keeps a card the user clicked full-size within the session", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative", { viewed: true })}</ul>`;
    const session = newListSession();
    // What the runner does with a click on the card.
    session.touched.add(jobIdAt(cardEl("4461649362").querySelector("strong")!)!);

    decorateDocuments([document], memory({}), { settings: OPENED_ONLY, session });

    expect(isCollapsed("4461649362")).toBe(false);
  });

  it("folds those jobs on the next search, which starts a fresh session", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative")}</ul>`;
    const first = newListSession();
    decorateDocuments([document], memory({}), { settings: OPENED_ONLY, session: first });
    markViewed("4461649362");

    const next = newListSession();
    decorateDocuments([document], memory({ "4461649362": openedEntry() }), {
      settings: OPENED_ONLY,
      session: next,
    });

    expect(isCollapsed("4461649362")).toBe(true);
  });
});

describe("telling one search from the next", () => {
  const base = "https://www.linkedin.com/jobs/search/?keywords=backend&geoId=104677530&f_WT=2";

  it("ignores the open job and tracking noise, which change on every click", () => {
    expect(searchKeyOf(`${base}&currentJobId=4461649362&origin=JOB_SEARCH_PAGE_JOB_FILTER`)).toBe(
      searchKeyOf(`${base}&currentJobId=4403602807&refId=abc&trackingId=xyz`),
    );
  });

  it("does not care about parameter order", () => {
    expect(searchKeyOf("https://www.linkedin.com/jobs/search/?f_WT=2&keywords=backend")).toBe(
      searchKeyOf("https://www.linkedin.com/jobs/search/?keywords=backend&f_WT=2"),
    );
  });

  it("changes with the query, a filter, the page of results, or the results UI", () => {
    const key = searchKeyOf(base);
    expect(searchKeyOf(base.replace("backend", "frontend"))).not.toBe(key);
    expect(searchKeyOf(base.replace("f_WT=2", "f_WT=1"))).not.toBe(key);
    expect(searchKeyOf(`${base}&start=25`)).not.toBe(key);
    expect(searchKeyOf(base.replace("/jobs/search/", "/jobs/search-results/"))).not.toBe(key);
  });
});

describe("which jobs count as already opened", () => {
  it("uses our own visit record, with no LinkedIn label and an unreadable language", () => {
    // The point of preferring our memory: it is the half of this feature that
    // keeps working when LinkedIn renames things or the member is not on English.
    document.documentElement.setAttribute("lang", "nl");
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Magazijnmedewerker")}</ul>`;

    const stats = decorateDocuments([document], memory({ "4461649362": openedEntry() }), {
      settings: ALL_ON,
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

  it("folds a tracked job even with no visit here, and says where it stands", () => {
    // Tracked from the website or another device: zero visits in this browser.
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative")}</ul>`;
    const entry = openedEntry({
      visits: 0,
      tracker: { status: "interviewing", appliedAt: "2026-09-10T10:00:00Z" },
    });

    const stats = decorateDocuments([document], memory({ "4461649362": entry }), {
      settings: OPENED_ONLY,
    });

    expect(stats.hiddenOpened).toBe(1);
    expect(stubText("4461649362")).toContain("Opened");
    expect(stubText("4461649362")).toContain("Interviewing");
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

describe("the side panel's Hide in results strip", () => {
  let container: HTMLDivElement;
  let root: Root;

  function stats(overrides: Partial<ListFilterStats> = {}): ListFilterStats {
    return {
      cards: 7,
      hiddenPromoted: 4,
      hiddenOpened: 2,
      revealed: 0,
      languageSupported: true,
      language: "en",
      at: Date.now(),
      ...overrides,
    };
  }

  async function mount(props: Parameters<typeof ListFilterStrip>[0]): Promise<HTMLDivElement> {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ListFilterStrip, props));
    });
    return container;
  }

  async function render(props: Parameters<typeof ListFilterStrip>[0]): Promise<string> {
    const el = await mount(props);
    const html = el.innerHTML;
    await act(async () => root.unmount());
    el.remove();
    return html;
  }

  const noop = () => {};
  const base = { onToggle: noop, onReveal: noop };

  it("says how many cards are hidden, without quoting a total it cannot know", async () => {
    const html = await render({ ...base, settings: ALL_ON, stats: stats() });

    expect(html).toContain("6 hidden");
    expect(html).not.toContain(" of ");
    expect(html).toContain(">Show<");
    // Each switch shows how many it folded.
    expect(html).toMatch(/Promoted<span[^>]*>4</);
    expect(html).toMatch(/Opened<span[^>]*>2</);
  });

  it("always shows the switches, even with no list on screen", async () => {
    const html = await render({
      ...base,
      settings: { hidePromoted: false, hideOpened: false },
      stats: null,
    });

    expect(html).toContain("Hide in results");
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain("hidden ·");
  });

  it("offers Hide again once the user has shown the folded cards", async () => {
    const html = await render({
      ...base,
      settings: ALL_ON,
      stats: stats({ hiddenPromoted: 0, hiddenOpened: 0, revealed: 6 }),
    });

    expect(html).toContain("6 shown");
    expect(html).toContain("Hide again");
  });

  it("disables only the promoted switch when the labels are unreadable", async () => {
    // "Opened" still works here — it comes from our own memory.
    const html = await render({
      ...base,
      settings: ALL_ON,
      stats: stats({ languageSupported: false, language: "nl", hiddenPromoted: 0 }),
    });

    expect(html).toContain("Promoted needs LinkedIn set to English");
    expect(html.match(/disabled=""/g)).toHaveLength(1);
  });

  it("toggles a switch and sends Show to the page", async () => {
    const onToggle = vi.fn();
    const onReveal = vi.fn();
    const el = await mount({
      settings: { hidePromoted: false, hideOpened: true },
      stats: stats({ hiddenPromoted: 0 }),
      onToggle,
      onReveal,
    });
    const button = (label: string) =>
      Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.startsWith(label))!;

    await act(async () => button("Promoted").click());
    await act(async () => button("Show").click());

    expect(onToggle).toHaveBeenCalledWith("hidePromoted", true);
    expect(onReveal).toHaveBeenCalledWith(true);
    await act(async () => root.unmount());
    el.remove();
  });
});

describe("which card a click landed on", () => {
  it("reads the id off the card on both results UIs", () => {
    document.body.innerHTML = `<ul>${oldUiCard("4461649362", "Warehouse Operative")}</ul>${newUiCard(
      "4443513173",
      "Engineering Manager",
    )}`;

    expect(jobIdAt(cardEl("4461649362").querySelector("strong")!)).toBe("4461649362");
    expect(jobIdAt(cardEl("4443513173").querySelector("[role='link']")!)).toBe("4443513173");
  });

  it("falls back to a job link, and is null anywhere else", () => {
    document.body.innerHTML = `
      <div class="rail"><a href="/jobs/view/4435435764/"><span>Picker</span></a></div>
      <button class="filter">Easy Apply</button>`;

    expect(jobIdAt(document.querySelector(".rail span")!)).toBe("4435435764");
    expect(jobIdAt(document.querySelector(".filter")!)).toBeNull();
  });
});

describe("where the chip row goes", () => {
  // Card structures measured on the live pages, 2026-09-25. jsdom has no
  // layout, so this pins the host; the indent (lining up with the text) is set
  // from real boxes in the browser.
  const entry = () => evaluatedEntry();

  it("goes inside the padded card's text column on /jobs/search/", () => {
    // li > div > div.job-card-container (row flex) > [text column, actions].
    // The old rule stopped at the bare div, which put the chips BELOW the card.
    document.body.innerHTML = `
      <ul>
        <li data-occludable-job-id="4468620525">
          <div>
            <div data-job-id="4468620525" class="job-card-container" style="display: flex">
              <div class="text">
                <div style="display: flex"><div class="logo"></div><div><a href="/jobs/view/4468620525/"><strong>Data-architect</strong></a><span>Veiligheidsregio Gelderland-Zuid</span></div></div>
                <ul class="footer" style="display: flex"><li>Viewed</li><li>Promoted</li></ul>
              </div>
              <div class="actions" style="display: flex"><button>Dismiss</button></div>
            </div>
          </div>
        </li>
      </ul>`;

    decorateDocuments([document], memory({ "4468620525": entry() }));

    const row = document.querySelector("[data-canvasjob-badges]");
    expect(row?.parentElement?.className).toBe("text");
  });

  it("goes inside the text column beside the logo on /jobs/search-results/", () => {
    // card[role=button] > column flex (padded) > row flex > [logo, text column].
    document.body.innerHTML = `
      <div componentkey="job-card-component-ref-4470492287" role="button" style="display: flex">
        <div componentkey="job-card-component-ref-4470492287" style="display: flex; flex-direction: column">
          <div style="display: flex">
            <figure></figure>
            <div class="text" style="display: flex; flex-direction: column"><p>Data Architect</p><p>Sia</p><p>Amsterdam (Hybrid)</p></div>
          </div>
        </div>
      </div>`;

    decorateDocuments([document], memory({ "4470492287": entry() }));

    const row = document.querySelector("[data-canvasjob-badges]");
    expect(row?.parentElement?.className).toBe("text");
  });

  it("never goes inside a link", () => {
    document.body.innerHTML = `
      <ul>
        <li data-occludable-job-id="4468620525">
          <a href="/jobs/view/4468620525/"><strong>Data-architect</strong><span>Veiligheidsregio Gelderland-Zuid</span></a>
        </li>
      </ul>`;

    decorateDocuments([document], memory({ "4468620525": entry() }));

    expect(document.querySelector("a [data-canvasjob-badges]")).toBeNull();
    expect(document.querySelector("li > [data-canvasjob-badges]")).not.toBeNull();
  });
});

describe("naming a folded job we have no memory of", () => {
  it("reads the /jobs/search-results/ title from its aria-hidden copy", () => {
    // Live structure, 2026-09-25: a screen-reader span (here empty) beside the
    // visible, aria-hidden title with a "verified" icon inside it. The card's
    // first line of text would be the company.
    document.body.innerHTML = `
      <div componentkey="job-card-component-ref-4470492287" role="button">
        <div componentkey="job-card-component-ref-4470492287">
          <figure><img alt=""></figure>
          <div>
            <p><span></span><span aria-hidden="true">Data Architect <span><svg aria-hidden="true"><path d=""></path></svg></span></span></p>
            <p>Sia</p><p>Amsterdam (Hybrid)</p>
            <p>Viewed</p><p>·</p><span>Posted 2 weeks ago</span><span aria-hidden="true">2 weeks ago</span>
          </div>
        </div>
      </div>`;

    decorateDocuments([document], memory({}), { settings: OPENED_ONLY });

    expect(stubText("4470492287")).toContain("Data Architect");
    expect(stubText("4470492287")).not.toContain("Sia");
  });
});
