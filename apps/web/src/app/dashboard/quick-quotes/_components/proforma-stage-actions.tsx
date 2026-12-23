'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { convertProformaToInvoiceAction } from '../actions';
import { ViewPdfButton } from '@/components/view-pdf-button';

export interface ProformaInfo {
  organizationId: string;
  appQuoteNumber: string;
  proforma: {
    id: string;
    number: string | null;
    url: string | null;
    createdAt: string | null;
  };
}

/**
 * Actions for a quote whose Zoho Proforma Invoice (Estimate) exists but is not yet
 * invoiced (status 'Proforma_Created'): view/download the proforma, open it in Zoho,
 * and convert it into a Tax Invoice.
 */
export function ProformaStageActions({ quoteId, info }: { quoteId: string; info: ProformaInfo }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);

  const handleConvert = () => {
    if (!confirm('इस Proforma Invoice को Zoho Tax Invoice में convert करें?')) return;
    setMsg(null);
    startTransition(async () => {
      const res = await convertProformaToInvoiceAction(quoteId);
      if (res.error) setMsg(res.error);
      else router.refresh();
    });
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2 flex-wrap justify-end">
        {/* Convert the proforma into a Tax Invoice */}
        <button type="button" disabled={pending} onClick={handleConvert}
          title="Proforma (Estimate) को Zoho Tax Invoice में convert करें"
          className="px-3.5 py-2 bg-amber-500 hover:bg-amber-600 disabled:bg-amber-300 text-white text-sm font-semibold rounded-lg transition-colors">
          {pending ? 'Converting…' : '⚡ Convert to Tax Invoice'}
        </button>

        {/* "View in Zoho" removed — the Proforma number in the header already links to Zoho. */}

        {/* Zoho's own Proforma Invoice (Estimate) PDF, cached in-app */}
        <ViewPdfButton
          orgId={info.organizationId}
          kind="estimate"
          docId={info.proforma.id}
          label="📄 Zoho Proforma"
          title="Zoho Books ka Proforma Invoice PDF (customer ko yahi bhejein)"
          className="px-3.5 py-2 border border-slate-300 text-slate-700 hover:bg-slate-50 text-sm font-medium rounded-lg disabled:opacity-50"
        />

        {/* App-rendered quote sheet (our own layout + app quote number) */}
        <a href={`/quotes/${quoteId}/print`} target="_blank" rel="noopener noreferrer"
          title="App ka apna quote sheet (app quote number + layout)"
          className="px-3.5 py-2 border border-slate-300 text-slate-700 hover:bg-slate-50 text-sm font-medium rounded-lg">
          📄 App Quote
        </a>
      </div>
      {msg && <span className="text-xs text-red-600 max-w-xs text-right">{msg}</span>}
    </div>
  );
}
