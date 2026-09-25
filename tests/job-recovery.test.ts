/**
 * Re-reading a job after its extraction failed (src/content/recovery.ts).
 *
 * 2026-09-25: a fresh load of /jobs/search/ left LinkedIn's details pane on its
 * spinner for longer than our 8s wait. We showed the "LinkedIn changed" wall,
 * spent the session's one diagnostic on it, and never looked at the job again —
 * the wall stayed up beside a posting that had since rendered. These tests pin
 * the three things that change: the job is re-read until it reads, a page that
 * is still loading is not reported as broken, and one that really is unreadable
 * still is.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createJobRecovery, RECOVERY_WINDOW_MS, UNREADABLE_AFTER_MS } from "@/content/recovery";
import type { ExtractionResult } from "@/lib/linkedin";
import type { DomDiagnosticsPayload, ExtensionMessage } from "@/shared/types";

const JOB = "4468620525";

function failed(overrides: Partial<ExtractionResult> = {}): ExtractionResult {
  return {
    extractor: "jobs-v1",
    jobId: JOB,
    outcome: "failed",
    job: null,
    fields: {
      title: { value: null, source: null },
      company: { value: null, source: null },
      location: { value: null, source: null },
      description: { value: null, source: null },
    },
    missing: ["title", "company", "location", "description"],
    loading: false,
    ...overrides,
  };
}

function readable(): ExtractionResult {
  return {
    ...failed(),
    outcome: "ok",
    loading: undefined,
    missing: ["location"],
    job: {
      linkedin_job_id: JOB,
      job_title: "Data-architect",
      job_company: "Veiligheidsregio Gelderland-Zuid",
      job_location: null,
      job_url: `https://www.linkedin.com/jobs/view/${JOB}/`,
      job_description: "Geef richting aan de manier waarop we data inzetten voor veiligheid.",
    },
  };
}

function setup() {
  let clock = 0;
  let page: ExtractionResult = failed({ loading: true });
  let current: string | null = JOB;
  const sent: ExtensionMessage[] = [];
  const recovered: ExtractionResult[] = [];
  const extract = vi.fn(() => page);

  const recovery = createJobRecovery({
    extract,
    currentJobId: () => current,
    diagnose: (r) => ({ job_id: r.jobId }) as unknown as DomDiagnosticsPayload,
    send: (m) => sent.push(m),
    onRecovered: (r) => recovered.push(r),
    now: () => clock,
  });

  return {
    recovery,
    sent,
    recovered,
    extract,
    // Advance the clock one second at a time, ticking like the content script.
    run(ms: number) {
      for (let t = 0; t < ms; t += 1000) {
        clock += 1000;
        recovery.tick();
      }
    },
    showPage(next: ExtractionResult) {
      page = next;
    },
    openJob(id: string | null) {
      current = id;
    },
  };
}

function failures(sent: ExtensionMessage[]) {
  return sent.filter(
    (m): m is Extract<ExtensionMessage, { type: "SCRAPE_FAILED" }> => m.type === "SCRAPE_FAILED",
  );
}

describe("a job LinkedIn is still loading", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("is reported as loading, with no diagnostic", () => {
    t.recovery.fail(failed({ loading: true }));

    expect(failures(t.sent)).toEqual([{ type: "SCRAPE_FAILED", jobId: JOB, reason: "loading", diagnostics: undefined }]);
  });

  it("is handed over the moment it renders", () => {
    t.recovery.fail(failed({ loading: true }));
    t.run(20_000);
    expect(t.recovered).toHaveLength(0);

    t.showPage(readable());
    t.run(1000);

    expect(t.recovered).toHaveLength(1);
    expect(t.recovered[0].job?.job_title).toBe("Data-architect");
    expect(t.recovery.jobId).toBeNull();
    // Nothing further was reported: no wall, no diagnostic.
    expect(failures(t.sent)).toHaveLength(1);
  });

  it("becomes the wall, with a diagnostic, once the loader is gone and it still does not read", () => {
    t.recovery.fail(failed({ loading: true }));
    t.showPage(failed({ loading: false }));

    // The loader going away is not enough on its own: the text may be a moment behind.
    t.run(UNREADABLE_AFTER_MS - 1000);
    expect(failures(t.sent)).toHaveLength(1);

    t.run(2000);
    const [, wall] = failures(t.sent);
    expect(wall.reason).toBe("unreadable");
    expect(wall.diagnostics).toBeDefined();

    // Reported once, not on every tick after.
    t.run(10_000);
    expect(failures(t.sent)).toHaveLength(2);
  });

  it("does not call a pane unreadable while its loader flickers", () => {
    t.recovery.fail(failed({ loading: true }));
    for (let i = 0; i < 10; i += 1) {
      t.showPage(failed({ loading: i % 2 === 0 ? false : true }));
      t.run(1000);
    }

    expect(failures(t.sent)).toHaveLength(1);
  });
});

describe("a page that is unreadable from the start", () => {
  it("gets the wall and the diagnostic straight away", () => {
    const t = setup();
    t.recovery.fail(failed({ loading: false }));

    const [wall] = failures(t.sent);
    expect(wall.reason).toBe("unreadable");
    expect(wall.diagnostics).toEqual({ job_id: JOB });
  });

  it("still recovers if the job reads later", () => {
    const t = setup();
    t.showPage(failed({ loading: false }));
    t.recovery.fail(failed({ loading: false }));
    t.run(5000);

    t.showPage(readable());
    t.run(1000);

    expect(t.recovered).toHaveLength(1);
    expect(failures(t.sent)).toHaveLength(1);
  });
});

describe("when the watch ends", () => {
  it("stops as soon as the user opens another job", () => {
    const t = setup();
    t.recovery.fail(failed({ loading: true }));
    t.openJob("4467554779");
    t.run(1000);

    expect(t.recovery.jobId).toBeNull();
    t.showPage(readable());
    t.run(5000);
    expect(t.recovered).toHaveLength(0);
  });

  it("stops after the recovery window", () => {
    const t = setup();
    t.recovery.fail(failed({ loading: true }));
    t.run(RECOVERY_WINDOW_MS + 1000);

    expect(t.recovery.jobId).toBeNull();
    const calls = t.extract.mock.calls.length;
    t.run(5000);
    expect(t.extract.mock.calls.length).toBe(calls);
  });

  it("does nothing when no job failed", () => {
    const t = setup();
    t.run(5000);

    expect(t.extract).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(0);
  });
});
