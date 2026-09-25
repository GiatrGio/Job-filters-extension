// Content script — runs on all of linkedin.com.
//
// Responsibilities:
//   1. Detect when the user is looking at a job posting (URL change or SPA nav).
//   2. Wait for the DOM to be populated, then scrape the job.
//   3. Send the scraped job to the background worker, which handles caching
//      and backend calls.
//
// It injects site-wide (not just /jobs/*) on purpose: LinkedIn is an SPA, and
// content scripts only inject on a full document load that matches the manifest
// pattern. If we matched only /jobs/*, a user who opens LinkedIn on the feed and
// then navigates into a job via pushState would never get a content script — and
// would have to hard-refresh for evaluations to work. The script no-ops on
// non-job URLs (getJobIdFromUrl returns null), so the cost off the jobs pages is
// just an idle locationchange listener and a cheap MutationObserver check.
//
// We debounce aggressively because LinkedIn's SPA re-renders a lot and we
// want at most one JOB_SCRAPED message per job view.

import { buildDomDiagnostics, extractJob, getJobIdFromUrl, waitForJobContent } from "@/lib/linkedin";
import type { ExtractionResult } from "@/lib/linkedin";
import type { ExtensionMessage, ScrapedJob } from "@/shared/types";
import { startJobListDecoration } from "./decorate";
import { extensionAlive } from "./lifecycle";
import { createJobRecovery } from "./recovery";

const DEBOUNCE_MS = 1500;
const URL_POLL_MS = 1000;
// How long a job must stay on screen, after it was scraped, before it counts as
// a visit. LinkedIn auto-selects the first card of every search result, so
// without this gate the top job of every search would be marked "seen" without
// the user ever choosing it. Combined with the debounce and the extraction
// wait, a visit means roughly four seconds of the job actually being in front
// of the user.
const VISIT_DWELL_MS = 2500;

type CanvasjobContentState = {
  rescan: () => void;
  // Stops every timer, observer and listener this copy started. Absent on
  // copies from before 2026-09-25, which cannot be stopped short of a reload.
  teardown?: () => void;
};

type CanvasjobWindow = typeof window & {
  __canvasjobContentScript?: CanvasjobContentState;
};

// --- URL change detection ----------------------------------------------------
// LinkedIn is an SPA, so we can't rely on page loads. Listen for:
//   1. popstate (back/forward)
//   2. pushState/replaceState (programmatic navigation — monkey-patched below)
//   3. MutationObserver fallback, for the rare case the SPA updates the DOM
//      without changing the URL.
//   4. A 1s URL poll — in the /jobs/search two-pane view, switching jobs swaps
//      content inside an iframe and only updates the URL's currentJobId, which
//      none of the above reliably catch.
// -----------------------------------------------------------------------------

// A copy already here is, almost always, an orphan: the background injects us
// only when no live content script answered its RESCAN, which is what happens
// after the extension is reloaded or updated under an open tab. Handing the
// page back to it (the old rule) left a tab where the side panel's switches did
// nothing until the page was reloaded. So the old copy is stopped and we start
// fresh; in the rare race where it was live after all, the cost is one repeat
// read of the open job.
const canvasWindow = window as CanvasjobWindow;
canvasWindow.__canvasjobContentScript?.teardown?.();
canvasWindow.__canvasjobContentScript = install();

function install(): CanvasjobContentState {
  let lastHandledJobId: string | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  // One wait at a time. LinkedIn mutates the page constantly while it loads,
  // and every quiet gap used to start another concurrent wait for the same job,
  // each ending in a message of its own. A single wait already follows the URL
  // (see waitForJobContent); anything that asks meanwhile is re-checked after.
  let waiting = false;
  let handleAgain = false;
  // The job waiting to be counted as a visit, held until the dwell gate passes.
  let pendingVisit: { jobId: string; title: string | null } | null = null;
  let visitTimer: ReturnType<typeof setTimeout> | null = null;

  function send(message: ExtensionMessage): void {
    try {
      chrome.runtime.sendMessage(message).catch((err) => {
        // This commonly happens after reloading the extension while LinkedIn tabs
        // stay open. The background worker will inject a fresh content script on
        // the next side-panel rescan.
        // eslint-disable-next-line no-console
        console.debug("[canvasjob] Could not send message from content script", err);
      });
    } catch (err) {
      // This commonly happens after reloading the extension while LinkedIn tabs
      // stay open. The background worker will inject a fresh content script on
      // the next side-panel rescan.
      // eslint-disable-next-line no-console
      console.debug("[canvasjob] Could not send message from content script", err);
    }
  }

  // "ok" → evaluate normally. "partial" → still evaluate (the description is
  // what the LLM reads) but attach a diagnostic so we learn which identity
  // selector broke. A clean scrape sends no diagnostics.
  function emitScraped(result: ExtractionResult, job: ScrapedJob): void {
    send({
      type: "JOB_SCRAPED",
      job,
      diagnostics: result.outcome === "partial" ? buildDomDiagnostics(result) : undefined,
    });
    scheduleVisit(result.jobId, job.job_title);
  }

  // A job that failed to read keeps being re-read while it stays open, and is
  // handed over the moment it reads (Measure 2 + 3; see recovery.ts).
  const recovery = createJobRecovery({
    extract: extractJob,
    currentJobId: () => getJobIdFromUrl(),
    diagnose: buildDomDiagnostics,
    send,
    onRecovered: (result) => {
      if (!result.job) return;
      lastHandledJobId = result.jobId;
      emitScraped(result, result.job);
    },
  });

  async function handlePossibleJobView(): Promise<void> {
    const jobId = getJobIdFromUrl();
    if (!jobId) return;
    if (jobId === lastHandledJobId) return;
    if (waiting) {
      handleAgain = true;
      return;
    }

    waiting = true;
    let result: ExtractionResult | null;
    try {
      result = await waitForJobContent();
    } finally {
      waiting = false;
    }

    // A copy stopped mid-wait (see teardown) reports nothing.
    if (tornDown) return;

    // null: not a job page after all (no job id).
    if (result) {
      lastHandledJobId = result.jobId;
      if (result.outcome === "failed" || result.job === null) {
        // Nothing to evaluate yet. The recovery tells the side panel whether
        // LinkedIn is still loading or the page is unreadable (the wall, plus a
        // diagnostic), then keeps re-reading the job.
        recovery.fail(result);
      } else {
        recovery.stop();
        emitScraped(result, result.job);
      }
    }

    if (handleAgain) {
      handleAgain = false;
      void handlePossibleJobView();
    }
  }

  // --- visit gate ------------------------------------------------------------
  // Recorded by the background worker, deliberately independent of whether the
  // side panel is open: "I have opened this before" has to be true for jobs the
  // user skimmed with the panel closed too.

  function flushVisit(): void {
    visitTimer = null;
    if (!pendingVisit) return;
    // The user moved on before the gate elapsed — that was a glance, not a visit.
    if (getJobIdFromUrl() !== pendingVisit.jobId) {
      pendingVisit = null;
      return;
    }
    // Opened in a background tab: keep it pending and count it if and when the
    // user actually switches to the tab (see the visibilitychange listener).
    if (document.visibilityState !== "visible") return;
    send({ type: "LOG_JOB_VISIT", jobId: pendingVisit.jobId, title: pendingVisit.title });
    pendingVisit = null;
  }

  function scheduleVisit(jobId: string, title: string | null): void {
    pendingVisit = { jobId, title };
    if (visitTimer) clearTimeout(visitTimer);
    visitTimer = setTimeout(flushVisit, VISIT_DWELL_MS);
  }

  function scheduleHandle(): void {
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      void handlePossibleJobView();
    }, DEBOUNCE_MS);
  }

  function rescan(): void {
    lastHandledJobId = null;
    recovery.stop();
    scheduleHandle();
  }

  (function hookHistory() {
    const fire = () => window.dispatchEvent(new Event("locationchange"));
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function (...args) {
      const r = origPush.apply(this, args);
      fire();
      return r;
    };
    history.replaceState = function (...args) {
      const r = origReplace.apply(this, args);
      fire();
      return r;
    };
    window.addEventListener("popstate", fire);
  })();

  window.addEventListener("locationchange", scheduleHandle);

  const observer = new MutationObserver(() => {
    const currentId = getJobIdFromUrl();
    if (currentId && currentId !== lastHandledJobId) scheduleHandle();
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // Safety net: in the /jobs/search two-pane view, switching jobs swaps the
  // content inside an iframe and updates the URL's `currentJobId` without
  // necessarily mutating the top document, so the listeners above may not fire.
  // Poll the URL so every job change is detected regardless.
  let lastSeenUrlJobId = getJobIdFromUrl();
  const urlPoll = setInterval(() => {
    if (!extensionAlive()) {
      teardown();
      return;
    }
    const id = getJobIdFromUrl();
    if (id && id !== lastSeenUrlJobId) {
      lastSeenUrlJobId = id;
      scheduleHandle();
    }
    // Same clock for re-reading a job that failed. A timer rather than the
    // MutationObserver, because the job may render inside the preload iframe,
    // whose mutations the top document's observer never sees.
    recovery.tick();
  }, URL_POLL_MS);

  function onVisibilityChange(): void {
    if (document.visibilityState === "visible" && pendingVisit && !visitTimer) {
      visitTimer = setTimeout(flushVisit, VISIT_DWELL_MS);
    }
  }
  document.addEventListener("visibilitychange", onVisibilityChange);

  // Badge LinkedIn's own job cards with what we already know about each job.
  const stopDecoration = startJobListDecoration();

  // The background worker asks for a re-scan when the side panel opens, so the
  // user sees a result for the job they're already viewing.
  function onMessage(message: ExtensionMessage): boolean {
    if (message.type === "RESCAN") {
      rescan();
    }
    return false;
  }
  chrome.runtime.onMessage.addListener(onMessage);

  let tornDown = false;
  function teardown(): void {
    if (tornDown) return;
    tornDown = true;
    clearInterval(urlPoll);
    if (pendingTimer) clearTimeout(pendingTimer);
    if (visitTimer) clearTimeout(visitTimer);
    observer.disconnect();
    recovery.stop();
    stopDecoration();
    window.removeEventListener("locationchange", scheduleHandle);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // extension context invalidated: nothing left to unhook
    }
  }

  // Handle the initial load.
  scheduleHandle();

  return { rescan, teardown };
}
