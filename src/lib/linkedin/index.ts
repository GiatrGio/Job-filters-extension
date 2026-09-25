// Public surface of the LinkedIn extraction adapter. Import from
// "@/lib/linkedin"; the per-variant extractors and DOM helpers are
// implementation details behind this barrel.

export { getJobIdFromUrl, jobMetaFromDocTitle } from "./identity";
export { extractJob, scrapeJob, waitForJobContent } from "./registry";
export { buildDomDiagnostics } from "./diagnostics";
export { candidateDocuments } from "./dom";
export { jobIdAt, scanAllJobCards, scanJobCards } from "./list/registry";
export { cardTitle } from "./list/title";
export { isLanguageSupported, NO_SIGNALS, readCardSignals, uiLanguage } from "./list/signals";
export type { JobCardSignals } from "./list/signals";
export { DECORATION_ATTR } from "./list/types";
export type { JobCardRef, JobListAdapter, JobListScan } from "./list/types";
export type {
  ExtractionContext,
  ExtractionFields,
  ExtractionOutcome,
  ExtractionResult,
  FieldProvenance,
  JobExtractor,
  JobField,
} from "./types";
