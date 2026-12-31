/**
 * Keeps subscriptions that belong together next to each other: all rows of one
 * customer, and all rows of one domain (even across differently named customers).
 * Groups stay in the order in which their first row appears, so pass rows already
 * sorted by expiry. Inside a group, rows of the same domain are adjacent.
 */
export function clusterByCustomerAndDomain<T>(
  rows: T[],
  customerOf: (row: T) => string | null | undefined,
  domainOf: (row: T) => string | null | undefined,
): T[][] {
  const parent = rows.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  const firstWithKey = new Map<string, number>();

  rows.forEach((row, i) => {
    const customer = customerOf(row)?.trim().toLowerCase();
    const domain = domainOf(row)?.trim().toLowerCase();
    for (const key of [customer && `c:${customer}`, domain && `d:${domain}`]) {
      if (!key) continue;
      const seen = firstWithKey.get(key);
      if (seen === undefined) firstWithKey.set(key, i);
      else parent[root(i)] = root(seen);
    }
  });

  const groups = new Map<number, Map<string, T[]>>();
  rows.forEach((row, i) => {
    let domains = groups.get(root(i));
    if (!domains) groups.set(root(i), (domains = new Map()));
    const domain = domainOf(row)?.trim().toLowerCase() ?? '';
    const list = domains.get(domain);
    if (list) list.push(row);
    else domains.set(domain, [row]);
  });

  return [...groups.values()].map((domains) => [...domains.values()].flat());
}
