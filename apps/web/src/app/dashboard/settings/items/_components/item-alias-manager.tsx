'use client';

import { useCallback, useEffect, useState } from 'react';

const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001/api';

interface Org { id: string; name: string; isActive?: boolean }

interface ItemRow {
  zohoId: string;
  name: string;
  aliasNames: string[];
  aliasItemIds: string[];
  subscriptionCount: number;
  lastSyncedAt: string | null;
}

// ── Small chip editor ────────────────────────────────────────────────
function ChipInput({
  values,
  onChange,
  placeholder,
  mono,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  mono?: boolean;
}) {
  const [draft, setDraft] = useState('');

  const add = () => {
    const v = draft.trim();
    if (!v) return;
    if (!values.includes(v)) onChange([...values, v]);
    setDraft('');
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {values.map((v) => (
        <span
          key={v}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-slate-100 border border-slate-200 text-slate-700 ${mono ? 'font-mono' : ''}`}
        >
          {v}
          <button
            type="button"
            onClick={() => onChange(values.filter((x) => x !== v))}
            className="text-slate-400 hover:text-red-500 leading-none"
            title="Remove"
          >
            ×
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); add(); }
        }}
        onBlur={add}
        placeholder={placeholder}
        className={`flex-1 min-w-[120px] px-2 py-1 rounded border border-slate-200 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 ${mono ? 'font-mono' : ''}`}
      />
    </div>
  );
}

export function ItemAliasManager() {
  const [orgs, setOrgs]               = useState<Org[]>([]);
  const [selectedOrg, setSelectedOrg] = useState('');
  const [q, setQ]                     = useState('');
  const [items, setItems]             = useState<ItemRow[]>([]);
  const [total, setTotal]             = useState(0);
  const [page, setPage]               = useState(1);
  const [loading, setLoading]         = useState(false);
  const [syncing, setSyncing]         = useState(false);
  const [savingId, setSavingId]       = useState<string | null>(null);
  const [savedId, setSavedId]         = useState<string | null>(null);
  const [dirty, setDirty]             = useState<Record<string, boolean>>({});
  const [notice, setNotice]           = useState<string | null>(null);

  const limit = 50;

  // Load orgs once.
  useEffect(() => {
    fetch(`${API_BASE}/organizations`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d: { organizations?: Array<Org> }) => {
        const active = (d.organizations ?? []).filter((o) => o.isActive !== false);
        setOrgs(active);
        if (active[0]) setSelectedOrg(active[0].id);
      })
      .catch(() => setNotice('Organizations load नहीं हो पाए'));
  }, []);

  const loadItems = useCallback(async () => {
    if (!selectedOrg) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ q, page: String(page), limit: String(limit) });
      const res = await fetch(`${API_BASE}/organizations/${selectedOrg}/items?${params}`, { credentials: 'include' });
      const data = await res.json() as { items: ItemRow[]; total: number };
      setItems(data.items ?? []);
      setTotal(data.total ?? 0);
      setDirty({});
    } catch {
      setNotice('Items load नहीं हो पाए');
    } finally {
      setLoading(false);
    }
  }, [selectedOrg, q, page]);

  useEffect(() => { void loadItems(); }, [loadItems]);

  const patchRow = (zohoId: string, patch: Partial<ItemRow>) => {
    setItems((prev) => prev.map((it) => (it.zohoId === zohoId ? { ...it, ...patch } : it)));
    setDirty((d) => ({ ...d, [zohoId]: true }));
  };

  const save = async (row: ItemRow) => {
    if (!selectedOrg) return;
    setSavingId(row.zohoId);
    try {
      const res = await fetch(`${API_BASE}/organizations/${selectedOrg}/items/${encodeURIComponent(row.zohoId)}/aliases`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ aliasNames: row.aliasNames, aliasItemIds: row.aliasItemIds }),
      });
      if (!res.ok) throw new Error();
      const saved = await res.json() as { aliasNames: string[]; aliasItemIds: string[] };
      patchRowSilent(row.zohoId, { aliasNames: saved.aliasNames, aliasItemIds: saved.aliasItemIds });
      setDirty((d) => { const n = { ...d }; delete n[row.zohoId]; return n; });
      setSavedId(row.zohoId);
      setTimeout(() => setSavedId((s) => (s === row.zohoId ? null : s)), 2000);
    } catch {
      setNotice(`${row.name}: save fail हुआ`);
    } finally {
      setSavingId(null);
    }
  };

  const patchRowSilent = (zohoId: string, patch: Partial<ItemRow>) =>
    setItems((prev) => prev.map((it) => (it.zohoId === zohoId ? { ...it, ...patch } : it)));

  const syncFromZoho = async () => {
    if (!selectedOrg) return;
    setSyncing(true);
    setNotice(null);
    try {
      const res = await fetch(`${API_BASE}/organizations/${selectedOrg}/sync-items`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json() as { synced?: number };
      setNotice(`Zoho से ${data.synced ?? 0} items sync हुए`);
      setPage(1);
      await loadItems();
    } catch {
      setNotice('Zoho sync fail हुआ');
    } finally {
      setSyncing(false);
    }
  };

  const copyId = (id: string) => { void navigator.clipboard?.writeText(id); };

  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="space-y-4">
      {/* Controls */}
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Organization</label>
          <select
            value={selectedOrg}
            onChange={(e) => { setSelectedOrg(e.target.value); setPage(1); }}
            className="px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 min-w-[220px]"
          >
            {orgs.length === 0 && <option value="">— No organizations —</option>}
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs font-medium text-slate-600 mb-1">Search</label>
          <input
            value={q}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
            placeholder="Item name, Zoho ID या alias…"
            className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        <button
          type="button"
          onClick={() => void syncFromZoho()}
          disabled={syncing || !selectedOrg}
          className="px-4 py-2 text-sm font-semibold text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
        >
          {syncing ? 'Syncing…' : '↻ Sync items from Zoho'}
        </button>
      </div>

      {notice && (
        <div className="px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 text-sm flex items-center justify-between">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} className="text-blue-400 hover:text-blue-600">×</button>
        </div>
      )}

      {/* Table */}
      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-500 text-xs uppercase tracking-wide">
            <tr>
              <th className="text-left font-medium px-4 py-3 w-[26%]">Item (current name)</th>
              <th className="text-left font-medium px-4 py-3 w-[16%]">Zoho Item ID</th>
              <th className="text-left font-medium px-4 py-3 w-[26%]">Alias Names (पुराने नाम)</th>
              <th className="text-left font-medium px-4 py-3 w-[22%]">Alias Item IDs (पुराने IDs)</th>
              <th className="text-right font-medium px-4 py-3 w-[10%]"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading && (
              <tr><td colSpan={5} className="px-4 py-10 text-center text-slate-400">Loading…</td></tr>
            )}
            {!loading && items.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-10 text-center text-slate-400">
                कोई item नहीं मिला। ऊपर &ldquo;Sync items from Zoho&rdquo; चलाएँ।
              </td></tr>
            )}
            {!loading && items.map((row) => (
              <tr key={row.zohoId} className="align-top hover:bg-slate-50/50">
                <td className="px-4 py-3">
                  <div className="font-medium text-slate-800">{row.name || <span className="text-slate-400">—</span>}</div>
                  {row.subscriptionCount > 0 && (
                    <div className="text-[11px] text-slate-400 mt-0.5">{row.subscriptionCount} subscription(s)</div>
                  )}
                </td>
                <td className="px-4 py-3">
                  <button
                    type="button"
                    onClick={() => copyId(row.zohoId)}
                    title="Copy ID"
                    className="font-mono text-xs text-slate-600 hover:text-blue-600 inline-flex items-center gap-1"
                  >
                    {row.zohoId}
                    <span className="text-slate-300">⧉</span>
                  </button>
                </td>
                <td className="px-4 py-3">
                  <ChipInput
                    values={row.aliasNames}
                    onChange={(next) => patchRow(row.zohoId, { aliasNames: next })}
                    placeholder="पुराना नाम + Enter"
                  />
                </td>
                <td className="px-4 py-3">
                  <ChipInput
                    values={row.aliasItemIds}
                    onChange={(next) => patchRow(row.zohoId, { aliasItemIds: next })}
                    placeholder="पुराना item_id + Enter"
                    mono
                  />
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => void save(row)}
                    disabled={savingId === row.zohoId || !dirty[row.zohoId]}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                      savedId === row.zohoId
                        ? 'bg-green-100 text-green-700'
                        : dirty[row.zohoId]
                          ? 'bg-blue-600 hover:bg-blue-700 text-white'
                          : 'bg-slate-100 text-slate-400 cursor-default'
                    }`}
                  >
                    {savingId === row.zohoId ? 'Saving…' : savedId === row.zohoId ? '✓ Saved' : 'Save'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {total > limit && (
        <div className="flex items-center justify-between text-sm text-slate-500">
          <span>{total} items · page {page} / {totalPages}</span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-3 py-1.5 border border-slate-300 rounded-lg disabled:opacity-40 hover:bg-slate-50"
            >
              ← Prev
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="px-3 py-1.5 border border-slate-300 rounded-lg disabled:opacity-40 hover:bg-slate-50"
            >
              Next →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
