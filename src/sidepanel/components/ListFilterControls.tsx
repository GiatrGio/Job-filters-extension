import { useCallback, useEffect, useState } from "react";
import {
  getListFilters,
  getListFilterStats,
  LIST_FILTER_STATS_KEY,
  LIST_FILTERS_KEY,
  setListFilters,
} from "@/lib/storage";
import { DEFAULT_LIST_FILTERS, type ListFilterSettings, type ListFilterStats } from "@/shared/types";

// Stats older than this describe a list the user has since navigated away from.
// We keep showing the toggles (they are still the user's settings) but stop
// quoting counts that no longer describe anything on screen.
const STATS_FRESH_MS = 5 * 60 * 1000;

/**
 * The "This search" block: what the content script is hiding from LinkedIn's
 * own results list, and the switches for it.
 *
 * It lives in the side panel rather than injected into LinkedIn's page because
 * the panel is ours — no placement to re-derive every time LinkedIn moves its
 * markup, and no second thing to keep working on a page we do not control.
 *
 * The COUNTS are the point. A list that suddenly has four cards in it reads as
 * a broken extension unless something says "11 of 25 hidden"; that line is what
 * separates this from the implementations people complain about.
 */
export function ListFilterPanel({
  settings,
  stats,
  onToggle,
  onShowAll,
}: {
  settings: ListFilterSettings;
  // null until the content script has run a pass on a list — i.e. the user is
  // not looking at job results.
  stats: ListFilterStats | null;
  onToggle: (key: keyof ListFilterSettings, value: boolean) => void;
  onShowAll: () => void;
}) {
  const fresh = stats !== null && Date.now() - stats.at < STATS_FRESH_MS;
  const onAList = fresh && stats.cards > 0;
  const anyOn = settings.hidePromoted || settings.hideOpened;

  // Nothing to say: not on a results list, and nothing being hidden anywhere.
  if (!onAList && !anyOn) return null;

  const hidden = onAList ? stats.hiddenPromoted + stats.hiddenOpened : 0;
  // Promoted jobs are found by reading LinkedIn's own label, which is
  // translated per member. Our visit record is not, so "jobs I've opened" keeps
  // working in every language.
  const promotedReadable = !fresh || stats.languageSupported;

  return (
    // Margins rather than a wrapper in App: the block renders nothing at all
    // most of the time, and an empty padded div would leave a gap above the job.
    <section className="mx-4 mt-3 rounded-lg border bg-muted/30 p-3">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-xs font-semibold text-foreground">This search</h2>
        {onAList && hidden > 0 && (
          <span className="text-[11px] font-medium text-teal-700">
            {hidden} of {stats.cards} hidden
          </span>
        )}
      </div>

      <Row
        label="Hide promoted jobs"
        checked={settings.hidePromoted}
        count={onAList ? stats.hiddenPromoted : null}
        disabled={!promotedReadable}
        hint={promotedReadable ? null : "Needs LinkedIn set to English"}
        onChange={(value) => onToggle("hidePromoted", value)}
      />
      <Row
        label="Hide jobs I've opened"
        checked={settings.hideOpened}
        count={onAList ? stats.hiddenOpened : null}
        onChange={(value) => onToggle("hideOpened", value)}
      />

      {hidden > 0 && (
        <button
          type="button"
          className="mt-2 w-full rounded-md border bg-background px-2 py-1.5 text-[11px] font-semibold text-foreground hover:bg-muted"
          onClick={onShowAll}
        >
          Show everything
        </button>
      )}

      <p className="mt-2 text-[10px] leading-snug text-muted-foreground">
        Hidden cards shrink to one line you can click to open back up.
      </p>
    </section>
  );
}

function Row({
  label,
  checked,
  count,
  disabled,
  hint,
  onChange,
}: {
  label: string;
  checked: boolean;
  count: number | null;
  disabled?: boolean;
  hint?: string | null;
  onChange: (value: boolean) => void;
}) {
  return (
    <label
      className={`flex items-center gap-2 py-1 text-xs ${
        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
      }`}
    >
      <input
        type="checkbox"
        className="h-3.5 w-3.5 accent-teal-700"
        checked={checked && !disabled}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="flex-1 text-foreground">{label}</span>
      {hint ? (
        <span className="text-[10px] text-muted-foreground">{hint}</span>
      ) : (
        count !== null && count > 0 && <span className="text-[11px] text-muted-foreground">{count}</span>
      )}
    </label>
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

export function ListFilterControls() {
  const { settings, stats, update } = useListFilters();

  return (
    <ListFilterPanel
      settings={settings}
      stats={stats}
      onToggle={(key, value) => update({ ...settings, [key]: value })}
      onShowAll={() => update({ hidePromoted: false, hideOpened: false })}
    />
  );
}
