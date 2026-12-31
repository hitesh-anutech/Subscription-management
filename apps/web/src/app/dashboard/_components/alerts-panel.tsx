'use client';

import { useState, useMemo } from 'react';
import { clusterByCustomerAndDomain } from '@/lib/expiry-order';
import { CustomerSubscriptions, type TableContext } from './customer-subscriptions';
import Link from 'next/link';
import { OrgBadge } from '@/components/org-badge';

export interface ExpiringSubscription {
  id: string;
  subscriptionNumber: string;
  zohoCustomerId: string | null;
  zohoCustomerName: string | null;
  zohoItemName: string | null;
  endDate: string;
  lifecycleStatus: string;
  domain: { domainName: string };
  organization: { id: string; name: string };
}

function daysLeft(dateStr: string) {
  return Math.ceil((new Date(dateStr).getTime() - Date.now()) / 86_400_000);
}

function fmt(dateStr: string) {
  return new Date(dateStr).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

type SectionFilter = 'all' | 'expired' | '7d' | '30d';

const PAGE_SIZES = [15, 25, 50];
const GRID = 'grid grid-cols-[16px_minmax(0,3fr)_minmax(0,2.5fr)_minmax(0,2fr)_minmax(0,1.5fr)] items-center gap-3';

export function AlertsPanel({
  expiringIn30,
  expiredSubs,
  urgentCount,
  tableContext,
}: {
  expiringIn30: ExpiringSubscription[];
  expiredSubs: ExpiringSubscription[];
  urgentCount: number;
  tableContext: TableContext;
}) {
  const [section, setSection] = useState<SectionFilter>('all');
  const [provider, setProvider] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const providers = useMemo(() => {
    const names = [...expiringIn30, ...expiredSubs].map((s) => s.organization.name);
    return Array.from(new Set(names)).sort();
  }, [expiringIn30, expiredSubs]);

  const urgentExpiringCount = useMemo(
    () => expiringIn30.filter((s) => daysLeft(s.endDate) <= 7).length,
    [expiringIn30],
  );

  const filteredExpired = useMemo(() => {
    if (section !== 'all' && section !== 'expired') return [];
    return expiredSubs.filter((s) => provider === 'all' || s.organization.name === provider);
  }, [expiredSubs, section, provider]);

  const filteredExpiring = useMemo(() => {
    if (section === 'expired') return [];
    return expiringIn30.filter((s) => {
      if (section === '7d' && daysLeft(s.endDate) > 7) return false;
      if (provider !== 'all' && s.organization.name !== provider) return false;
      return true;
    });
  }, [expiringIn30, section, provider]);

  // Soon-expiring first (still actionable), then expired with the most recent on top
  const rows = useMemo(() => [...filteredExpiring, ...filteredExpired], [filteredExpiring, filteredExpired]);

  // One entry per customer (customers sharing a domain are kept in the same entry)
  const groups = useMemo(
    () =>
      clusterByCustomerAndDomain(rows, (s) => s.zohoCustomerName, (s) => s.domain.domainName).map(
        (items) => ({ key: items[0].zohoCustomerName ?? items[0].id, items }),
      ),
    [rows],
  );

  const totalPages = Math.max(1, Math.ceil(groups.length / pageSize));
  const current = Math.min(page, totalPages);
  const first = (current - 1) * pageSize;
  const pageGroups = groups.slice(first, first + pageSize);

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const PAGER: { label: string; to: number; disabled: boolean }[] = [
    { label: '« First', to: 1, disabled: current === 1 },
    { label: '‹ Prev', to: current - 1, disabled: current === 1 },
    { label: 'Next ›', to: current + 1, disabled: current === totalPages },
    { label: 'Last »', to: totalPages, disabled: current === totalPages },
  ];

  const TABS: { key: SectionFilter; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'expired', label: `Expired (${expiredSubs.length})` },
    { key: '7d', label: `Urgent (${urgentExpiringCount})` },
    { key: '30d', label: '30 days' },
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-slate-100 pb-2">
        <h2 className="text-base font-bold text-slate-800 flex items-center gap-2">
          <span>⚠️</span> Subscription Alerts
          {urgentCount > 0 && (
            <span className="px-2.5 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px] font-extrabold uppercase tracking-wider animate-pulse">
              {urgentCount} urgent
            </span>
          )}
        </h2>
        <Link href="/dashboard/subscriptions?expiring=30" className="text-xs font-bold text-blue-600 hover:text-blue-700 hover:underline">
          All expiring →
        </Link>
      </div>

      {/* Filter bar */}
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex bg-slate-100 rounded-lg p-0.5 gap-0.5">
          {TABS.map((tab) => (
            <button
              key={tab.key}
              onClick={() => { setSection(tab.key); setPage(1); }}
              className={`px-3 py-1.5 rounded-md text-xs font-bold transition-all ${
                section === tab.key
                  ? 'bg-white text-slate-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {providers.length > 1 && (
          <select
            value={provider}
            onChange={(e) => { setProvider(e.target.value); setPage(1); }}
            className="text-xs font-bold text-slate-600 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 hover:border-slate-300 transition-colors"
          >
            <option value="all">All Providers</option>
            {providers.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="text-xs text-slate-400 text-center py-4">No alerts match the selected filter.</p>
      ) : (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
          <div className={`${GRID} px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500`}>
            <span />
            <span>Customer</span>
            <span>Domain</span>
            <span>Status</span>
            <span>Company</span>
          </div>
          <div className="divide-y divide-slate-100">
            {pageGroups.map((g) => {
              const open = expanded.has(g.key);
              const customer = g.items[0].zohoCustomerName ?? '—';
              const domains = [...new Set(g.items.map((s) => s.domain.domainName))];
              const companies = [...new Set(g.items.map((s) => s.organization.name))];
              const expiredCount = g.items.filter((s) => daysLeft(s.endDate) < 0).length;
              const soon = g.items.filter((s) => daysLeft(s.endDate) >= 0);
              const nextIn = soon.length ? Math.min(...soon.map((s) => daysLeft(s.endDate))) : null;
              return (
                <div key={g.key}>
                  {/* The whole row toggles; the arrow is the keyboard control, so the link can sit beside it */}
                  <div
                    onClick={() => toggle(g.key)}
                    className={`${GRID} cursor-pointer px-4 py-2.5 text-xs transition-colors ${open ? 'bg-blue-50/60' : 'hover:bg-slate-50'}`}
                  >
                    <button
                      type="button"
                      aria-expanded={open}
                      aria-label={`${open ? 'Hide' : 'Show'} subscriptions of ${customer}`}
                      className="text-slate-400 text-[10px]"
                    >
                      {open ? '▼' : '▶'}
                    </button>
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate font-bold text-slate-800" title={customer}>{customer}</span>
                      {g.items[0].zohoCustomerId && (
                        <Link
                          href={`/dashboard/customers/${g.items[0].zohoCustomerId}?org_id=${g.items[0].organization.id}`}
                          onClick={(e) => e.stopPropagation()}
                          title="Open customer page"
                          className="shrink-0 text-blue-600 hover:text-blue-800 font-bold"
                        >
                          ↗
                        </Link>
                      )}
                      {g.items.length > 1 && (
                        <span className="shrink-0 px-1.5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-bold">
                          {g.items.length}
                        </span>
                      )}
                    </span>
                    <span className="truncate font-semibold text-slate-600" title={domains.join(', ')}>
                      {domains[0]}
                      {domains.length > 1 && <span className="text-slate-400"> +{domains.length - 1} more</span>}
                    </span>
                    <span className="flex flex-wrap gap-1">
                      {expiredCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-md bg-red-100 text-red-700 text-[10px] font-extrabold uppercase">
                          Expired{g.items.length > 1 ? ` ${expiredCount}` : ''}
                        </span>
                      )}
                      {nextIn !== null && (
                        <span
                          className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold uppercase ${
                            nextIn <= 7 ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'
                          }`}
                        >
                          {nextIn === 0 ? 'Today' : nextIn === 1 ? 'Tomorrow' : `In ${nextIn} days`}
                          {soon.length > 1 ? ` · ${soon.length}` : ''}
                        </span>
                      )}
                    </span>
                    <span className="flex flex-wrap gap-1">
                      {companies.map((name) => <OrgBadge key={name} name={name} />)}
                    </span>
                  </div>
                  {open && <CustomerSubscriptions items={g.items} context={tableContext} />}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap px-4 py-2.5 border-t border-slate-200 text-xs font-semibold text-slate-500">
            <span>
              Customers {first + 1}–{first + pageGroups.length} of {groups.length} · {rows.length} subscriptions
            </span>
            <div className="flex items-center gap-1.5">
              <select
                aria-label="Customers per page"
                value={pageSize}
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
                className="bg-white border border-slate-200 rounded-lg px-2 py-1"
              >
                {PAGE_SIZES.map((n) => (
                  <option key={n} value={n}>{n} / page</option>
                ))}
              </select>
              <span className="px-2">Page {current} of {totalPages}</span>
              {PAGER.map((b) => (
                <button
                  key={b.label}
                  type="button"
                  disabled={b.disabled}
                  onClick={() => setPage(b.to)}
                  className="bg-white border border-slate-200 rounded-lg px-2.5 py-1 hover:border-slate-300 disabled:opacity-40 disabled:cursor-default"
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
