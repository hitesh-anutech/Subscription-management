/**
 * Picks the "Last Quote" / "Last Invoice" shown in the subscription list.
 *
 * - Pro-rata documents are never shown. Fresh, Renewal and Transfer are, and so
 *   are documents whose business type was left blank (or "No") in Zoho: many real
 *   renewal quotes are never tagged.
 * - Last Invoice is the invoice raised against the Last Quote; if that quote is
 *   not invoiced yet, there is no Last Invoice.
 * - A standalone invoice is used only when there is no eligible quote at all.
 */

export interface DocRef {
  quoteId: string | null;
  quoteNumber: string | null;
  quoteDate: Date | string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  invoiceDate: Date | string | null;
}

export interface CachedDoc extends DocRef {
  businessType: string | null;
  quoteStatus: string | null;
  invoiceStatus: string | null;
  lines: Array<{ name: string; domain: string | null }>;
}

export interface HistoryDoc extends DocRef {
  businessType: string; // Renewal | Fresh | ProRata
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const isProRata = (type: string | null) => /pro.?rata/i.test(type ?? '');
const time = (d: Date | string | null) => (d ? new Date(d).getTime() : 0);

export function pickLastDocs(input: {
  docs: CachedDoc[];
  history: HistoryDoc[];
  domainName: string;
  /** Set when the domain has several subscriptions, so lines must match the item too. */
  itemName: string | null;
}) {
  const { docs, history, domainName, itemName } = input;

  const excluded = new Set<string>();
  for (const d of docs) {
    if (!isProRata(d.businessType)) continue;
    if (d.quoteNumber) excluded.add(d.quoteNumber);
    if (d.invoiceNumber) excluded.add(d.invoiceNumber);
  }

  const own = docs.filter(d => d.lines.some(l =>
    norm(l.domain) === norm(domainName) && (itemName === null || norm(l.name) === norm(itemName))));

  const candidates: DocRef[] = own
    .filter(d => !isProRata(d.businessType))
    .map(d => {
      const quoteOk = norm(d.quoteStatus) !== 'void';
      const invoiceOk = norm(d.invoiceStatus) !== 'void';
      return {
        quoteId: quoteOk ? d.quoteId : null,
        quoteNumber: quoteOk ? d.quoteNumber : null,
        quoteDate: quoteOk ? d.quoteDate : null,
        invoiceId: invoiceOk ? d.invoiceId : null,
        invoiceNumber: invoiceOk ? d.invoiceNumber : null,
        invoiceDate: invoiceOk ? d.invoiceDate : null,
      };
    });

  // History rows cover documents created here that the Zoho cache has not picked up yet.
  for (const h of history) {
    if (h.businessType === 'ProRata') continue;
    if ((h.quoteNumber && excluded.has(h.quoteNumber)) || (h.invoiceNumber && excluded.has(h.invoiceNumber))) continue;
    const match = candidates.find(c =>
      (h.quoteNumber && c.quoteNumber === h.quoteNumber) || (h.invoiceNumber && c.invoiceNumber === h.invoiceNumber));
    if (!match) candidates.push({ ...h });
    else if (!match.invoiceNumber && h.invoiceNumber) {
      match.invoiceId = h.invoiceId;
      match.invoiceNumber = h.invoiceNumber;
      match.invoiceDate = h.invoiceDate;
    }
  }

  const latest = (list: DocRef[], date: (d: DocRef) => Date | string | null) =>
    [...list].sort((a, b) => time(date(b)) - time(date(a)))[0];

  const quote = latest(candidates.filter(c => c.quoteNumber), c => c.quoteDate);
  const invoiceSource = quote ?? latest(candidates.filter(c => c.invoiceNumber), c => c.invoiceDate);

  return {
    /** False when nothing is known about this subscription's documents. */
    known: own.length > 0 || history.some(h => h.quoteNumber || h.invoiceNumber),
    lastQuoteId: quote?.quoteId ?? null,
    lastQuoteNumber: quote?.quoteNumber ?? null,
    lastQuoteDate: quote?.quoteDate ? new Date(quote.quoteDate) : null,
    lastInvoiceId: invoiceSource?.invoiceNumber ? invoiceSource.invoiceId : null,
    lastInvoiceNumber: invoiceSource?.invoiceNumber ?? null,
    lastInvoiceDate: invoiceSource?.invoiceNumber && invoiceSource.invoiceDate ? new Date(invoiceSource.invoiceDate) : null,
  };
}
