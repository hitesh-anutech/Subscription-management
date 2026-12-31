'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { SubscriptionsTable, type Subscription } from '../subscriptions/_components/subscriptions-table';

export interface TableContext {
  isAdmin: boolean;
  categories: { itemValue: string; itemLabel: string }[];
  resellerNames: Record<string, string>;
}

// Some resellers have hundreds of rows; loading them in chunks also keeps the URL short.
const CHUNK = 25;

/** Full subscription rows (same table and actions as the Subscriptions page) for one customer. */
export function CustomerSubscriptions({ items, context }: { items: { id: string }[]; context: TableContext }) {
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<Subscription[] | null>(null);
  const [failed, setFailed] = useState(false);

  const pages = Math.ceil(items.length / CHUNK);
  const current = Math.min(page, pages - 1);

  // `items` gets a new identity after router.refresh(), so edits made in the table are re-read.
  useEffect(() => {
    let stale = false;
    const ids = items.slice(current * CHUNK, (current + 1) * CHUNK).map((s) => s.id);
    setFailed(false);
    api
      .get<{ subscriptions: Subscription[] }>(`/subscriptions?ids=${ids.join(',')}&limit=${CHUNK}`)
      .then(({ subscriptions }) => {
        if (stale) return;
        // keep the dashboard's order: rows of one domain stay together
        const byId = new Map(subscriptions.map((s) => [s.id, s]));
        setRows(ids.flatMap((id) => byId.get(id) ?? []));
      })
      .catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [items, current]);

  return (
    <div className="px-4 py-3 bg-slate-50 border-t border-slate-200">
      {failed && <p className="text-xs text-red-600 py-2">Could not load the subscriptions. Close and open the row to retry.</p>}
      {!failed && !rows && <p className="text-xs text-slate-400 py-2">Loading…</p>}
      {rows && <SubscriptionsTable key={current} embedded subscriptions={rows} {...context} />}
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 pt-2 text-xs font-semibold text-slate-500">
          <span>
            {current * CHUNK + 1}–{Math.min((current + 1) * CHUNK, items.length)} of {items.length}
          </span>
          <button type="button" disabled={current === 0} onClick={() => setPage(current - 1)}
            className="bg-white border border-slate-200 rounded-lg px-2.5 py-1 disabled:opacity-40">
            ‹ Prev
          </button>
          <button type="button" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}
            className="bg-white border border-slate-200 rounded-lg px-2.5 py-1 disabled:opacity-40">
            Next ›
          </button>
        </div>
      )}
    </div>
  );
}
