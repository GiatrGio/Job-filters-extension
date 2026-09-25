// After a failed extraction, keep reading the same job instead of giving up.
//
// 2026-09-25: on a fresh load of /jobs/search/ LinkedIn kept the details pane
// on its own spinner for longer than waitForJobContent's 8s. The content script
// then marked the job as handled, so nothing ever looked at it again: the side
// panel stayed on the "LinkedIn changed" wall next to a posting that had since
// rendered and would have read perfectly well. Only "Try again" or opening
// another job cleared it.
//
// Now a failure starts a watch: while the job stays open, it is re-read once a
// second (for up to RECOVERY_WINDOW_MS) and handed over the moment it reads.
//
// The watch also decides what the failure IS:
//   - LinkedIn's loader still up → the job has not arrived. The panel says it
//     is waiting, and no diagnostic is sent: the one-per-session diagnostic was
//     being spent on slow pages, which tell us nothing about LinkedIn's markup.
//   - the loader gone and the job still unreadable → markup we cannot parse.
//     The wall, plus the diagnostic that shows what changed.

import type { ExtractionResult } from "@/lib/linkedin";
import type { DomDiagnosticsPayload, ExtensionMessage, ScrapeFailureReason } from "@/shared/types";

// How long a failed job keeps being re-read. Generous on purpose: a retry is
// one extraction pass, and the alternative is a wall only a click can clear.
export const RECOVERY_WINDOW_MS = 2 * 60 * 1000;
// Between LinkedIn's loader going away and the description arriving, a pane is
// briefly neither loading nor readable. Only a failure that outlasts this counts
// as unreadable.
export const UNREADABLE_AFTER_MS = 3_000;

export interface RecoveryDeps {
  extract: () => ExtractionResult | null;
  currentJobId: () => string | null;
  diagnose: (result: ExtractionResult) => DomDiagnosticsPayload;
  send: (message: ExtensionMessage) => void;
  // The job read after all. The content script sends it on like any other.
  onRecovered: (result: ExtractionResult) => void;
  now?: () => number;
}

export interface JobRecovery {
  // waitForJobContent gave up on this job: report it and start watching.
  fail(result: ExtractionResult): void;
  // Driven by a timer, once a second. A no-op when nothing is being watched.
  tick(): void;
  stop(): void;
  // The job being watched, if any.
  readonly jobId: string | null;
}

interface Watch {
  jobId: string;
  reported: ScrapeFailureReason;
  since: number;
  // When the loader was first seen gone while the job still did not read.
  unreadableSince: number | null;
}

export function createJobRecovery(deps: RecoveryDeps): JobRecovery {
  const now = deps.now ?? Date.now;
  let watch: Watch | null = null;

  function report(result: ExtractionResult, reason: ScrapeFailureReason): void {
    deps.send({
      type: "SCRAPE_FAILED",
      jobId: result.jobId,
      reason,
      diagnostics: reason === "unreadable" ? deps.diagnose(result) : undefined,
    });
  }

  return {
    fail(result) {
      const reason: ScrapeFailureReason = result.loading ? "loading" : "unreadable";
      report(result, reason);
      watch = { jobId: result.jobId, reported: reason, since: now(), unreadableSince: null };
    },

    tick() {
      if (!watch) return;
      // The user moved on (a new job gets its own handling), or we have tried
      // long enough.
      if (deps.currentJobId() !== watch.jobId || now() - watch.since > RECOVERY_WINDOW_MS) {
        watch = null;
        return;
      }

      let result: ExtractionResult | null = null;
      try {
        result = deps.extract();
      } catch {
        // A document torn down mid-read; the next tick tries again.
      }
      if (!result || result.jobId !== watch.jobId) return;

      if (result.outcome !== "failed" && result.job) {
        watch = null;
        deps.onRecovered(result);
        return;
      }

      // Already on the wall: keep trying quietly, it can still recover.
      if (watch.reported === "unreadable") return;

      if (result.loading) {
        watch.unreadableSince = null;
        return;
      }
      watch.unreadableSince ??= now();
      if (now() - watch.unreadableSince >= UNREADABLE_AFTER_MS) {
        report(result, "unreadable");
        watch.reported = "unreadable";
      }
    },

    stop() {
      watch = null;
    },

    get jobId() {
      return watch?.jobId ?? null;
    },
  };
}
