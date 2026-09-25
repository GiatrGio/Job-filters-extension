import { afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { getJobIdFromUrl, jobMetaFromDocTitle, scrapeJob, waitForJobContent } from "@/lib/linkedin";
import { jobsV1Extractor } from "@/lib/linkedin/jobs-v1.extractor";
import { snapshotFromDocuments } from "@/lib/linkedin/snapshot";
import type { ExtractionContext } from "@/lib/linkedin";

// Resolve from the project root (vitest's cwd). We avoid import.meta.url here:
// under the jsdom environment it resolves to the page URL (https://linkedin.com),
// not a file path, which breaks fileURLToPath.
const fixturesDir = path.resolve(process.cwd(), "tests/fixtures") + path.sep;
const fixtures = existsSync(fixturesDir)
  ? readdirSync(fixturesDir).filter((f) => f.endsWith(".html"))
  : [];

// --- Pure-function sanity check ----------------------------------------------
// Proves the jsdom harness runs even before any fixture exists.
describe("getJobIdFromUrl", () => {
  it("extracts the id from a /jobs/view/ url", () => {
    expect(getJobIdFromUrl("https://www.linkedin.com/jobs/view/4267892341/")).toBe("4267892341");
  });

  it("extracts the id from a currentJobId query param", () => {
    expect(
      getJobIdFromUrl("https://www.linkedin.com/jobs/collections/recommended/?currentJobId=4267892341"),
    ).toBe("4267892341");
  });
});

// --- Document <title> fallback parser ----------------------------------------
describe("jobMetaFromDocTitle", () => {
  it("parses the '<Title> | <Company> | LinkedIn' shape (new hashed-class UI)", () => {
    expect(jobMetaFromDocTitle("Backend (Mid-Level) Software Engineer | Granular Energy | LinkedIn")).toEqual({
      title: "Backend (Mid-Level) Software Engineer",
      company: "Granular Energy",
      location: null,
    });
  });

  it("parses the '<Company> hiring <Title> in <Location>' shape (standalone view)", () => {
    expect(jobMetaFromDocTitle("Acme Corp hiring Senior Backend Engineer in Remote, EU | LinkedIn")).toEqual({
      title: "Senior Backend Engineer",
      company: "Acme Corp",
      location: "Remote, EU",
    });
  });

  it("strips a leading unread-count badge", () => {
    expect(jobMetaFromDocTitle("(14) Backend Engineer | Granular Energy | LinkedIn")).toMatchObject({
      title: "Backend Engineer",
      company: "Granular Energy",
    });
  });

  it("returns nulls for a non-job title (e.g. the feed)", () => {
    expect(jobMetaFromDocTitle("(14) LinkedIn")).toEqual({ title: null, company: null, location: null });
  });

  it("is null-safe", () => {
    expect(jobMetaFromDocTitle(null)).toEqual({ title: null, company: null, location: null });
  });
});

// --- Extractor outcome logic -------------------------------------------------
// The extractor is pure given an ExtractionContext, so we drive it with isolated
// DOMParser documents instead of the global jsdom document. This is the contract
// Measure 2 (wall vs. evaluate) and Measure 3 (diagnostics) depend on.
function docFrom(bodyHtml: string): Document {
  return new DOMParser().parseFromString(
    `<!DOCTYPE html><html><body>${bodyHtml}</body></html>`,
    "text/html",
  );
}

function ctxFrom(bodyHtml: string, docTitle: string): ExtractionContext {
  return { jobId: "999", documents: [docFrom(bodyHtml)], docTitle };
}

const LONG_DESC =
  "We are hiring a backend engineer to build and operate our APIs, data " +
  "pipelines, and services. You will work across the stack and own delivery.";

describe("jobsV1Extractor.extract", () => {
  it("outcome 'ok' when description + identity selectors all match", () => {
    const result = jobsV1Extractor.extract(
      ctxFrom(
        `<div class="job-details-jobs-unified-top-card__job-title">Senior Backend Engineer</div>
         <div class="job-details-jobs-unified-top-card__company-name"><a>Acme Corp</a></div>
         <div id="job-details">${LONG_DESC}</div>`,
        "Senior Backend Engineer | Acme Corp | LinkedIn",
      ),
    );
    expect(result.outcome).toBe("ok");
    expect(result.job?.job_title).toBe("Senior Backend Engineer");
    expect(result.job?.job_company).toBe("Acme Corp");
    expect(result.fields.title.source).toBe(".job-details-jobs-unified-top-card__job-title");
    // location is optional, so its absence does not break "ok".
    expect(result.missing).not.toContain("title");
    expect(result.missing).not.toContain("company");
  });

  it("falls back to the document <title> for identity (and records the source)", () => {
    const result = jobsV1Extractor.extract(
      ctxFrom(`<div id="job-details">${LONG_DESC}</div>`, "Data Scientist | Globex | LinkedIn"),
    );
    expect(result.outcome).toBe("ok");
    expect(result.fields.title).toEqual({ value: "Data Scientist", source: "doc-title" });
    expect(result.fields.company).toEqual({ value: "Globex", source: "doc-title" });
  });

  it("outcome 'partial' when description is present but identity is unrecoverable", () => {
    const result = jobsV1Extractor.extract(
      ctxFrom(`<div id="job-details">${LONG_DESC}</div>`, "(14) LinkedIn"),
    );
    expect(result.outcome).toBe("partial");
    expect(result.job).not.toBeNull();
    expect(result.job?.job_description).toContain("backend engineer");
    expect(result.missing).toEqual(expect.arrayContaining(["title", "company"]));
    expect(result.fields.description.source).toBe("#job-details");
  });

  // Trimmed from the diagnostic snapshot for job 4467354815 (2026-09-21):
  // /jobs/search/ captured while the details pane was still loading. The title
  // and the "About the job" heading had rendered; the body, company and
  // location had not.
  const searchPane = (company: string, body: string) => `
    <main class="scaffold-layout__list-detail">
      <div class="scaffold-layout__list-detail-inner">
        <div class="scaffold-layout__list">
          <ul>
            <li data-occludable-job-id="4467354815">
              <div class="artdeco-entity-lockup__title"><a><strong>Coding Tutor</strong></a></div>
              <div class="artdeco-entity-lockup__subtitle"><span>Mindora World</span></div>
              <div class="artdeco-entity-lockup__caption"><ul><li><span>Mumbai, Maharashtra, India (Remote)</span></li></ul></div>
            </li>
            <li data-occludable-job-id="4467851475">
              <div class="artdeco-entity-lockup__title"><a><strong>The Core Engineering - Payments Tech - Vice President - Hyderabad</strong></a></div>
              <div class="artdeco-entity-lockup__subtitle"><span>Goldman Sachs</span></div>
              <div class="artdeco-entity-lockup__caption"><ul><li><span>Hyderabad, Telangana, India (On-site)</span></li></ul></div>
            </li>
          </ul>
        </div>
        <div class="scaffold-layout__detail jobs-search__job-details">
          <div class="job-details-jobs-unified-top-card__job-title"><h1><a>Coding Tutor</a></h1></div>
          <div class="job-details-jobs-unified-top-card__primary-description-container">
            <span class="job-details-jobs-unified-top-card__company-name">${company}</span>
          </div>
          <article class="jobs-description__container">
            <div class="jobs-description__content">
              <div class="jobs-box__html-content" id="job-details">
                <h2 class="text-heading-large"> About the job </h2>
                <div class="mt4">${body}</div>
              </div>
              <div class="jobs-description__details">
                <div role="status"><div class="scaffold-skeleton-text scaffold-skeleton--shimmer"></div></div>
              </div>
            </div>
          </article>
          <div class="artdeco-loader"><div class="a11y-text" role="alert">Loading job details</div></div>
        </div>
      </div>
    </main>`;

  it("waits (outcome 'failed') while the description container holds only its heading", () => {
    const result = jobsV1Extractor.extract(ctxFrom(searchPane("", ""), "(24) Search all Jobs | LinkedIn"));
    // Not "partial" with "About the job" as the description, and not the
    // anchor heuristic climbing to the results list either.
    expect(result.outcome).toBe("failed");
    expect(result.job).toBeNull();
    expect(result.fields.description).toEqual({ value: null, source: null });
  });

  it("reads the same pane once LinkedIn has filled it in", () => {
    const result = jobsV1Extractor.extract(
      ctxFrom(searchPane("<a>Mindora World</a>", `<p>${LONG_DESC}</p>`), "(24) Search all Jobs | LinkedIn"),
    );
    expect(result.outcome).toBe("ok");
    expect(result.job?.job_company).toBe("Mindora World");
    expect(result.job?.job_description).toContain("backend engineer");
    expect(result.job?.job_description).not.toContain("Goldman Sachs");
    expect(result.fields.description.source).toBe("#job-details");
  });

  it("outcome 'failed' (no job) when no description can be found", () => {
    const result = jobsV1Extractor.extract(
      ctxFrom(`<div>nothing useful here</div>`, "(14) LinkedIn"),
    );
    expect(result.outcome).toBe("failed");
    expect(result.job).toBeNull();
    expect(result.missing).toContain("description");
    // A page with no loader on it is not "still loading": this one is the wall.
    expect(result.loading).toBe(false);
  });

  // Trimmed from the diagnostic snapshot for job 4470947770 (2026-09-25): a
  // fresh load of /jobs/search/ where the details pane still held nothing but
  // LinkedIn's spinner after our 8s wait. The side panel showed the "LinkedIn
  // changed" wall for a job that had simply not loaded yet.
  const spinnerPane = `
    <main id="main" class="scaffold-layout__list-detail">
      <div class="scaffold-layout__list-detail-inner scaffold-layout__list-detail-inner--grow">
        <div class="scaffold-layout__list">
          <ul>
            <li class="scaffold-layout__list-item" data-occludable-job-id="4468620525">
              <div data-job-id="4468620525" class="display-flex job-card-container relative job-card-list">
                <div class="artdeco-entity-lockup__title"><a class="job-card-container__link"><span><strong>Data-architect</strong></span></a></div>
                <div class="artdeco-entity-lockup__subtitle"><span>Veiligheidsregio Gelderland-Zuid</span></div>
                <div class="artdeco-entity-lockup__caption"><ul><li><span>Nijmegen, Gelderland, Netherlands (Hybrid)</span></li></ul></div>
                <ul class="job-card-list__footer-wrapper">
                  <li class="job-card-container__footer-item job-card-container__footer-job-state t-bold">Viewed</li>
                  <li class="job-card-container__footer-item"><span>Promoted</span></li>
                </ul>
              </div>
            </li>
            <li class="scaffold-layout__list-item" data-occludable-job-id="4467554779">
              <div data-job-id="4467554779" class="display-flex job-card-container relative job-card-list">
                <div class="artdeco-entity-lockup__title"><a class="job-card-container__link"><span><strong>Sales Manager</strong></span></a></div>
                <div class="artdeco-entity-lockup__subtitle"><span>VSTEP Simulation</span></div>
              </div>
            </li>
          </ul>
        </div>
        <div class="scaffold-layout__detail overflow-x-hidden jobs-search__job-details">
          <div class="jobs-search__job-details--wrapper">
            <div></div>
            <div class="display-flex justify-center full-height align-items-center">
              <div id="ember28" class="artdeco-loader ember-view">
                <span class="artdeco-loader__bars"></span><span class="artdeco-loader__bars"></span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>`;

  it("reports a pane still on LinkedIn's spinner as loading, not unreadable", () => {
    const result = jobsV1Extractor.extract(ctxFrom(spinnerPane, "Search all Jobs | LinkedIn"));
    expect(result.outcome).toBe("failed");
    expect(result.job).toBeNull();
    expect(result.loading).toBe(true);
  });

  it("also counts the half-rendered pane (heading only) as loading", () => {
    // The 2026-09-21 two-step load keeps the same loader up until the body arrives.
    const result = jobsV1Extractor.extract(ctxFrom(searchPane("", ""), "(24) Search all Jobs | LinkedIn"));
    expect(result.outcome).toBe("failed");
    expect(result.loading).toBe(true);
  });

  it("does not flag a successful read as loading", () => {
    const result = jobsV1Extractor.extract(
      ctxFrom(searchPane("<a>Mindora World</a>", `<p>${LONG_DESC}</p>`), "(24) Search all Jobs | LinkedIn"),
    );
    expect(result.outcome).toBe("ok");
    expect(result.loading).toBeUndefined();
  });
});

// --- Waiting for the job to render -------------------------------------------
describe("waitForJobContent", () => {
  const JOB_VIEW = "/jobs/view/4267892341/";

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
    history.replaceState(null, "", JOB_VIEW);
  });

  it("gives a job that replaces the one being waited for a full wait of its own", async () => {
    // 2026-09-25: LinkedIn's URL named one job while the pane was loading, then
    // moved to another. The second job must not inherit what was left of the
    // first one's 8 seconds.
    vi.useFakeTimers();
    history.replaceState(null, "", "/jobs/search/?currentJobId=4470947770");
    document.body.innerHTML = "<main><div>nothing rendered yet</div></main>";

    let settled: Awaited<ReturnType<typeof waitForJobContent>> | undefined;
    void waitForJobContent({ timeoutMs: 8000, pollMs: 250 }).then((r) => {
      settled = r;
    });

    await vi.advanceTimersByTimeAsync(6000);
    history.replaceState(null, "", "/jobs/search/?currentJobId=4468620525");
    await vi.advanceTimersByTimeAsync(4000);
    // Ten seconds since the wait began, but only four since the job changed.
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(4500);
    expect(settled?.jobId).toBe("4468620525");
    expect(settled?.outcome).toBe("failed");
  });

  it("resolves as soon as the job reads", async () => {
    vi.useFakeTimers();
    history.replaceState(null, "", "/jobs/search/?currentJobId=4468620525");
    document.body.innerHTML = "<main><div>nothing rendered yet</div></main>";

    let settled: Awaited<ReturnType<typeof waitForJobContent>> | undefined;
    void waitForJobContent({ timeoutMs: 8000, pollMs: 250 }).then((r) => {
      settled = r;
    });
    await vi.advanceTimersByTimeAsync(1000);
    document.body.innerHTML = `<div id="job-details">${LONG_DESC}</div>`;
    await vi.advanceTimersByTimeAsync(300);

    expect(settled?.jobId).toBe("4468620525");
    expect(settled?.outcome).not.toBe("failed");
  });
});

// --- Diagnostics snapshot sanitizer (PII guarantees) -------------------------
// This is the privacy-critical path: the snapshot must capture the JOB subtree
// (structure + job text) while EXCLUDING the member's identity and the global
// chrome. These tests pin those guarantees.
describe("snapshotFromDocuments", () => {
  it("scopes to <main> and excludes the global nav (member identity)", () => {
    const doc = docFrom(
      `<div id="global-nav"><span>Jane Doe</span><a href="/in/jane">Me</a></div>
       <main>
         <h1 class="_hashed1">Senior Backend Engineer</h1>
         <div class="_hashed2">Acme Corp</div>
         <section id="job-details">${LONG_DESC}</section>
       </main>`,
    );
    const html = snapshotFromDocuments([doc], []) ?? "";
    expect(html).toContain("Senior Backend Engineer");
    expect(html).toContain("_hashed1"); // structure preserved for selector fixes
    expect(html).not.toContain("Jane Doe"); // nav is outside <main> — never captured
    expect(html).not.toContain("global-nav");
  });

  it("strips scripts and all media (no avatars/image URLs)", () => {
    const doc = docFrom(
      `<main>
         <script>alert('x')</script>
         <img class="avatar" src="https://cdn/pic.jpg" alt="Jane Doe">
         <section id="job-details">${LONG_DESC}</section>
       </main>`,
    );
    const html = snapshotFromDocuments([doc], []) ?? "";
    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("pic.jpg");
    expect(html).toContain("job-details");
  });

  it("keeps structural attributes but drops href/src/aria-label", () => {
    const doc = docFrom(
      `<main><a class="keep-me" id="x" role="link" href="https://www.linkedin.com/in/jane"
         aria-label="Message Jane Doe" data-test="job-title">${LONG_DESC}</a></main>`,
    );
    const html = snapshotFromDocuments([doc], []) ?? "";
    expect(html).toContain('class="keep-me"');
    expect(html).toContain('data-test="job-title"');
    expect(html).not.toContain("href");
    expect(html).not.toContain("aria-label");
    expect(html).not.toContain("/in/jane");
  });

  it("redacts the member name, emails and phone numbers from text", () => {
    const doc = docFrom(
      `<main><section id="job-details">${LONG_DESC} Contact Jane Doe at
       jane@example.com or call +30 210 1234567 today.</section></main>`,
    );
    const html = snapshotFromDocuments([doc], ["Jane Doe"]) ?? "";
    expect(html).not.toContain("Jane Doe");
    expect(html).toContain("[redacted-name]");
    expect(html).not.toContain("jane@example.com");
    expect(html).toContain("[redacted-email]");
    expect(html).not.toContain("1234567");
    expect(html).toContain("[redacted-phone]");
  });

  it("drops the global nav even in the body fallback (no <main>)", () => {
    const doc = docFrom(
      `<div id="global-nav"><span>Jane Doe</span></div>
       <div class="job-card"><h1>Title Here</h1><p>${LONG_DESC}</p></div>`,
    );
    const html = snapshotFromDocuments([doc], []) ?? "";
    expect(html).not.toContain("Jane Doe");
    expect(html).not.toContain("global-nav");
    expect(html).toContain("job-card");
    expect(html).toContain("Title Here");
  });
});

// --- Captured-DOM replay -----------------------------------------------------
// Drop a real LinkedIn job page's outer HTML into tests/fixtures/*.html
// (see tests/fixtures/README.md). Each fixture is replayed through the actual
// scraper. With a fixture from a "broken" client bucket this goes RED today
// (null title/company) and must go GREEN once the scraper is fixed.
function loadFixture(name: string): void {
  const html = readFileSync(fixturesDir + name, "utf8");
  document.open();
  document.write(html);
  document.close();
}

describe.skipIf(fixtures.length === 0)("scrapeJob against captured LinkedIn DOM", () => {
  for (const name of fixtures) {
    it(`${name}: extracts title, company and description`, () => {
      loadFixture(name);
      const job = scrapeJob();

      // Surfaces what the scraper actually saw when an assertion fails.
      // eslint-disable-next-line no-console
      console.log(`[${name}]`, {
        title: job?.job_title,
        company: job?.job_company,
        location: job?.job_location,
        descLen: job?.job_description?.length ?? 0,
      });

      expect(job, "scrapeJob returned null — no description found in the fixture").not.toBeNull();
      expect(
        job?.job_description?.length ?? 0,
        "job_description looks empty",
      ).toBeGreaterThan(100);
      expect(job?.job_title, "job_title is null — scraper could not read the title").toBeTruthy();
      expect(job?.job_company, "job_company is null — scraper could not read the company").toBeTruthy();
    });
  }
});
