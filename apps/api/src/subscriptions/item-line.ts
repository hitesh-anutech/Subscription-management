interface Line {
  name: string;
  qty: number;
  rate: number;
  startDate: string | null;
  endDate: string | null;
}

export type ItemMatch = 'matched' | 'none' | 'ambiguous';

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Finds the line(s) of a quote / invoice that belong to the subscription's item.
 * A document can carry other charges for the same domain (e.g. support), so the
 * line is chosen by item name, never by position.
 *
 * Several lines of the item with the same rate and period are added up; if they
 * differ there is no safe single value, so the result is 'ambiguous'.
 */
export function matchItemLine<T extends Line>(lines: T[], itemNames: Array<string | null | undefined>) {
  const names = new Set(itemNames.filter(Boolean).map(n => norm(n as string)));
  const own = lines.filter(l => names.has(norm(l.name)));
  const marked = lines.map(l => ({ ...l, isSubscriptionItem: own.includes(l) }));

  const first = own[0];
  if (!first) return { lines: marked, syncLine: null, itemMatch: 'none' as ItemMatch };
  const same = own.every(l => l.rate === first.rate && l.startDate === first.startDate && l.endDate === first.endDate);
  if (!same) return { lines: marked, syncLine: null, itemMatch: 'ambiguous' as ItemMatch };

  return {
    lines: marked,
    syncLine: { ...first, qty: own.reduce((sum, l) => sum + l.qty, 0) },
    itemMatch: 'matched' as ItemMatch,
  };
}
