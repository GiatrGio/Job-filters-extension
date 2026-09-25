import { useCallback, useEffect, useState } from "react";
import { Check, EyeOff } from "lucide-react";
import {
  getListFilters,
  getListFilterStats,
  LIST_FILTER_STATS_KEY,
  LIST_FILTERS_KEY,
  setListFilters,
} from "@/lib/storage";
import {
  DEFAULT_LIST_FILTERS,
  type ExtensionMessage,
  type ListFilterSettings,
  type ListFilterStats,
} from "@/shared/types";

// Stats older than this describe a list the user has since navigated away from.
// The content script refreshes a live list's numbers every minute, so only a
// list that is really gone ages past this.
const STATS_FRESH_MS = 5 * 60 * 1000;

/**
 * The "Hide in results" strip, pinned above the footer: the switches for what
 * the content script folds in LinkedIn's own results list, and how much it
 * folded on the page in view.
 *
 * It sits in the panel's frame rather than in the scrolling job view because
 * it acts on the LIST, not on the job the panel is showing — the same reason
 * the profile picker lives in the footer. Pinned, it is always one glance away
 * without scrolling, and it never pushes the job header down (the 0.5.1 block
 * did both wrong: it sat above the header and moved with each job).
 *
 * The count is what makes a short list read as intended rather than broken:
 * "6 hidden · Show". It never quotes a total — LinkedIn renders only a window
 * of the results, so any "of N" would be the window, not the search.
 */
export function ListFilterStrip({
  settings,
  stats,
  onToggle,
  onReveal,
}: {
  settings: ListFilterSettings;
  // null until the content script has run a pass on a list.
  stats: ListFilterStats | null;
  onToggle: (key: keyof ListFilterSettings, value: boolean) => void;
  // true: unfold everything in this search. false: fold it back.
  onReveal: (reveal: boolean) => void;
}) {
  const fresh = stats !== null && Date.now() - stats.at < STATS_FRESH_MS;
  const onAList = fresh && stats.cards > 0;
  const hidden = onAList ? stats.hiddenPromoted + stats.hiddenOpened : 0;
  const revealed = onAList ? (stats.revealed ?? 0) : 0;
  // Promoted jobs are found by reading LinkedIn's own label, which is
  // translated per member. Our visit record is not, so "Opened" keeps working
  // in every language.
  const promotedReadable = !fresh || stats.languageSupported;

  return (
    <section className="border-t bg-muted/40 px-3 py-2" aria-label="Hide in results">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <EyeOff size={13} aria-hidden="true" /> Hide in results
        </span>
        {hidden > 0 ? (
          <span className="text-xs text-muted-foreground">
            {hidden} hidden ·{" "}
            <button
              type="button"
              onClick={() => onReveal(true)}
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              Show
            </button>
          </span>
        ) : revealed > 0 ? (
          <span className="text-xs text-muted-foreground">
            {revealed} shown ·{" "}
            <button
              type="button"
              onClick={() => onReveal(false)}
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              Hide again
            </button>
          </span>
        ) : null}
      </div>

      <div className="mt-1.5 flex flex-wrap gap-1.5">
        <TogglePill
          label="Promoted"
          pressed={settings.hidePromoted && promotedReadable}
          count={onAList ? stats.hiddenPromoted : 0}
          disabled={!promotedReadable}
          title={
            promotedReadable
              ? "Fold the jobs LinkedIn labels Promoted"
              : "Needs LinkedIn set to English"
          }
          onClick={() => onToggle("hidePromoted", !settings.hidePromoted)}
        />
        <TogglePill
          label="Opened"
          pressed={settings.hideOpened}
          count={onAList ? stats.hiddenOpened : 0}
          title="Fold the jobs you opened or tracked before this search"
          onClick={() => onToggle("hideOpened", !settings.hideOpened)}
        />
      </div>

      {!promotedReadable && (
        <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground">
          Promoted needs LinkedIn set to English.
        </p>
      )}
    </section>
  );
}

// Same pill as the Glassdoor / Indeed links, filled with the primary colour
// while it is on — the panel's one idiom for a small on/off choice.
function TogglePill({
  label,
  pressed,
  count,
  disabled,
  title,
  onClick,
}: {
  label: string;
  pressed: boolean;
  count: number;
  disabled?: boolean;
  title: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        pressed
          ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
          : "border-border bg-background text-foreground hover:bg-accent"
      }`}
    >
      {pressed && <Check size={12} aria-hidden="true" />}
      {label}
      {pressed && count > 0 && (
        <span className="tabular-nums text-primary-foreground/70">{count}</span>
      )}
    </button>
  );
}

/** Storage wiring: reads both keys once, then follows them. */
export function useListFilters() {
  const [settings, setSettings] = useState<ListFilterSettings>(DEFAULT_LIST_FILTERS);
  const [stats, setStats] = useState<ListFilterStats | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [s, st] = await Promise.all([getListFilters(), getListFilterStats()]);
      if (!alive) return;
      setSettings(s);
      setStats(st);
    })();

    const onChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ): void => {
      if (areaName !== "local") return;
      if (LIST_FILTERS_KEY in changes) {
        const next = changes[LIST_FILTERS_KEY].newValue as Partial<ListFilterSettings> | undefined;
        setSettings({ ...DEFAULT_LIST_FILTERS, ...(next ?? {}) });
      }
      if (LIST_FILTER_STATS_KEY in changes) {
        setStats((changes[LIST_FILTER_STATS_KEY].newValue as ListFilterStats) ?? null);
      }
    };

    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      alive = false;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  // Write only. The listener above is what updates local state, so the panel
  // and the content script always agree on what storage says.
  const update = useCallback((next: ListFilterSettings) => {
    void setListFilters(next);
  }, []);

  return { settings, stats, update };
}

// "Show" / "Hide again" act on the list the user is looking at, so they go to
// the active tab only — not through storage, which every LinkedIn tab hears.
async function sendReveal(reveal: boolean): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) return;
    await chrome.tabs.sendMessage(tab.id, {
      type: "LIST_FILTER_REVEAL",
      reveal,
    } satisfies ExtensionMessage);
  } catch {
    // Not a LinkedIn tab, or its content script is gone after an extension
    // reload. Nothing is folded there either way.
  }
}

export function ListFilterControls() {
  const { settings, stats, update } = useListFilters();

  return (
    <ListFilterStrip
      settings={settings}
      stats={stats}
      onToggle={(key, value) => update({ ...settings, [key]: value })}
      onReveal={(reveal) => void sendReveal(reveal)}
    />
  );
}
