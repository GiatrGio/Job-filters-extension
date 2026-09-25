// Background service worker.
//
// Responsibilities:
//   1. Track whether the side panel is currently open (via a long-lived port).
//   2. Route messages from the content script — but only evaluate when the
//      side panel is open, so users don't burn quota on background work they
//      can't see.
//   3. Call the backend /evaluate endpoint (with Supabase JWT). The backend
//      owns the evaluation cache, keyed on (user, job, filters_hash), so it
//      stays correct when filters change.
//   4. Forward the result to the side panel (and persist as "last" so the
//      panel can render immediately on subsequent opens).
//
// Service workers can be terminated between events. The connected-port set
// below is recreated on wake; that's fine because if the service worker died
// the side panel's port disconnected too, and the panel will reconnect on its
// next render.

import { api, ApiError } from "@/lib/api";
import { recordJobFit, recordJobVerdict, recordJobVisit } from "@/lib/jobMemory";
import { setLastEvaluation, setLastFit, setOnboardingComplete } from "@/lib/storage";
import type {
  DomDiagnosticsPayload,
  ExtensionMessage,
  ScrapedJob,
  StoredEvaluation,
  StoredFit,
  UsageOut,
} from "@/shared/types";

const SIDEPANEL_PORT_NAME = "sidepanel";
const sidepanelPorts = new Set<chrome.runtime.Port>();

// Cost control for DOM diagnostics: at most one report per browser session.
// chrome.storage.session is in-memory (cleared on browser restart) and
// background-only by default, so it's a clean cross-tab, per-session guard.
const DIAGNOSTIC_SESSION_FLAG = "domDiagnosticSentThisSession";

function isSidepanelOpen(): boolean {
  return sidepanelPorts.size > 0;
}

async function forwardToSidepanel(message: ExtensionMessage): Promise<void> {
  // `sendMessage` with no target delivers to all extension pages/workers,
  // which includes the side panel if it's open. Errors here mean the panel
  // isn't open — not a problem, the panel will pull from storage on open.
  chrome.runtime.sendMessage(message).catch(() => {});
}

async function evaluateJob(job: ScrapedJob): Promise<void> {
  try {
    const response = await api.evaluate(job);
    const stored: StoredEvaluation = { job, response, storedAt: Date.now() };
    await setLastEvaluation(stored);
    // Remember the verdict so the job's card in LinkedIn's list can show it
    // later without another call. This also records the filter set behind it as
    // the active one, which is how stale verdicts stop being shown.
    void recordJobVerdict(job.linkedin_job_id, response.results, { title: job.job_title });
    await forwardToSidepanel({ type: "EVALUATION_READY", job, response });
  } catch (err) {
    const status = err instanceof ApiError ? err.status : undefined;
    const message = err instanceof Error ? err.message : String(err);
    const details = evaluationErrorDetails(err);
    await forwardToSidepanel({
      type: "EVALUATION_ERROR",
      jobId: job.linkedin_job_id,
      error: message,
      status,
      ...details,
    });
  }
}

// Fit runs in parallel with evaluateJob (a separate backend call + cache) so a
// slow fit never delays the filter checklist. Independently swallows its own
// errors and forwards its own message, so one side failing never affects the
// other.
async function evaluateFit(job: ScrapedJob): Promise<void> {
  try {
    const response = await api.evaluateFit(job);
    const stored: StoredFit = {
      jobId: job.linkedin_job_id,
      response,
      storedAt: Date.now(),
    };
    await setLastFit(stored);
    void recordJobFit(job.linkedin_job_id, response.fit?.score);
    await forwardToSidepanel({ type: "FIT_READY", job, response });
  } catch (err) {
    const status = err instanceof ApiError ? err.status : undefined;
    const message = err instanceof Error ? err.message : String(err);
    await forwardToSidepanel({
      type: "FIT_ERROR",
      jobId: job.linkedin_job_id,
      error: message,
      status,
    });
  }
}

function evaluationErrorDetails(err: unknown): { plan?: string; usage?: UsageOut } {
  if (!(err instanceof ApiError)) return {};
  const body = err.body;
  if (!body || typeof body !== "object") return {};
  const parsed = body as { plan?: unknown; usage?: unknown };
  return {
    plan: typeof parsed.plan === "string" ? parsed.plan : undefined,
    usage: isUsageOut(parsed.usage) ? parsed.usage : undefined,
  };
}

function isUsageOut(value: unknown): value is UsageOut {
  if (!value || typeof value !== "object") return false;
  const usage = value as Partial<UsageOut>;
  return (
    typeof usage.used === "number" &&
    typeof usage.limit === "number" &&
    typeof usage.period === "string"
  );
}

async function handleScrapedJob(job: ScrapedJob, diagnostics?: DomDiagnosticsPayload): Promise<void> {
  // Fire diagnostics regardless of panel state so we learn about partial
  // breakage even for users who never open the panel — it's capped at one per
  // session and doesn't touch the user's quota.
  if (diagnostics) void maybeSendDiagnostics(diagnostics);
  if (!isSidepanelOpen()) {
    return;
  }
  await forwardToSidepanel({ type: "JOB_SCRAPED", job });
  // Filters and fit are independent backend calls; fire both concurrently so
  // total latency is max(filter, fit) rather than the sum.
  await Promise.all([evaluateJob(job), evaluateFit(job)]);
}

async function handleScrapeFailed(
  message: Extract<ExtensionMessage, { type: "SCRAPE_FAILED" }>,
): Promise<void> {
  // Only an unreadable page carries diagnostics. A job LinkedIn has not
  // finished loading says nothing about its markup, and must not spend the
  // session's one report (2026-09-25).
  if (message.diagnostics) void maybeSendDiagnostics(message.diagnostics);
  if (!isSidepanelOpen()) {
    return;
  }
  // The wall (or the "waiting for LinkedIn" card) instead of a half-broken
  // result. The ~50KB snapshot stays here; the panel only needs the reason.
  await forwardToSidepanel({ type: "SCRAPE_FAILED", jobId: message.jobId, reason: message.reason });
}

// Best-effort, fire-and-forget DOM telemetry. Never disrupts the user: any
// failure (offline, signed out, endpoint down) is swallowed, and the session
// flag is released so a later failure in the same session can retry.
async function maybeSendDiagnostics(payload: DomDiagnosticsPayload): Promise<void> {
  try {
    const existing = await chrome.storage.session.get(DIAGNOSTIC_SESSION_FLAG);
    if (existing[DIAGNOSTIC_SESSION_FLAG]) return;
    await chrome.storage.session.set({ [DIAGNOSTIC_SESSION_FLAG]: true });
    await api.sendDomDiagnostics(payload);
  } catch (err) {
    await chrome.storage.session.remove(DIAGNOSTIC_SESSION_FLAG).catch(() => {});
    // eslint-disable-next-line no-console
    console.debug("[canvasjob] Could not send DOM diagnostics", err);
  }
}

// Ask any active LinkedIn tabs to re-emit their current job. Used when the
// side panel just opened, so the user sees a result for the job they're
// already viewing instead of having to navigate away and back.
async function requestRescanFromLinkedInTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: "https://www.linkedin.com/jobs/*" });
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    void rescanLinkedInTab(tab.id);
  }
}

function getContentScriptFiles(): string[] {
  const manifest = chrome.runtime.getManifest();
  return (
    manifest.content_scripts
      ?.filter((script) => script.matches?.some((match) => match.includes("linkedin.com")))
      .flatMap((script) => script.js ?? []) ?? []
  );
}

async function injectContentScript(tabId: number): Promise<void> {
  const files = getContentScriptFiles();
  if (files.length === 0) return;
  await chrome.scripting.executeScript({
    target: { tabId },
    files,
  });
}

async function rescanLinkedInTab(tabId: number): Promise<void> {
  const rescanMessage = { type: "RESCAN" } satisfies ExtensionMessage;
  try {
    await chrome.tabs.sendMessage(tabId, rescanMessage);
  } catch {
    // Existing LinkedIn tabs do not always receive the new content script after
    // an extension reload. Inject it on demand, then ask it to emit the current
    // job again.
    try {
      await injectContentScript(tabId);
      await chrome.tabs.sendMessage(tabId, rescanMessage);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.debug("[canvasjob] Could not rescan LinkedIn tab", tabId, err);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== SIDEPANEL_PORT_NAME) return;
  sidepanelPorts.add(port);
  port.onDisconnect.addListener(() => {
    sidepanelPorts.delete(port);
  });
  void requestRescanFromLinkedInTabs();
});

chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, _sendResponse) => {
  if (message.type === "JOB_SCRAPED") {
    void handleScrapedJob(message.job, message.diagnostics);
    return false;
  }
  if (message.type === "SCRAPE_FAILED") {
    void handleScrapeFailed(message);
    return false;
  }
  if (message.type === "LOG_JOB_VISIT") {
    // Recorded whether or not the side panel is open — it costs nothing and
    // a visit the user made with the panel closed is still a visit.
    void recordJobVisit(message.jobId, { title: message.title });
    return false;
  }
  if (message.type === "REQUEST_EVALUATION") {
    // Manual re-evaluate from the side panel — refresh both filters and fit.
    void evaluateJob(message.job);
    void evaluateFit(message.job);
    return false;
  }
  if (message.type === "REQUEST_RESCAN") {
    // Side panel asks for the current job to be re-emitted (e.g. after the
    // user switched the active profile).
    void requestRescanFromLinkedInTabs();
    return false;
  }
  return false;
});

// Clicking the toolbar icon opens the side panel for the current tab.
chrome.action.onClicked.addListener((tab) => {
  if (tab.id !== undefined) {
    chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  }
});

// On install, make the side-panel button work on LinkedIn tabs by default,
// and on a fresh install (not update / browser reload) open the guided setup
// wizard — sign in, define filters, add a CV, then land on LinkedIn — so the
// user goes from "Add to Chrome" to a working extension without hunting for it.
chrome.runtime.onInstalled.addListener((details) => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
  if (details.reason === "install") {
    // Write the flag before opening so the options page reads `false` and
    // renders the wizard on first paint.
    void setOnboardingComplete(false).then(() => {
      chrome.runtime.openOptionsPage?.();
    });
  } else if (details.reason === "update") {
    // Existing users have already set up filters — never surface the first-run
    // wizard on an extension update.
    void setOnboardingComplete(true);
  }
});
