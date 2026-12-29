import type { PrismaService } from '../prisma/prisma.service';

/**
 * Adds a paid Pro-rata row's licences to its subscription exactly once.
 * The same invoice can be seen many times (manual refresh, page load, cron,
 * webhook), so the row is claimed first; only the winner adds the quantity.
 * Returns true when the quantity was added by this call.
 */
export async function applyProRataOnce(
  prisma: PrismaService,
  row: { id: string; subscriptionId: string; quoteId: string | null; quantity: unknown },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.$executeRaw`
      UPDATE renewal_history SET quantity_applied_at = now()
      WHERE subscription_id = ${row.subscriptionId}::uuid
        AND business_type = 'Pro-rata'
        AND (id = ${row.id}::uuid OR quote_id = ${row.quoteId})
        AND quantity_applied_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM renewal_history done
          WHERE done.subscription_id = ${row.subscriptionId}::uuid
            AND done.quote_id = ${row.quoteId}
            AND done.business_type = 'Pro-rata'
            AND done.quantity_applied_at IS NOT NULL
        )`;
    if (claimed === 0) return false;
    await tx.subscription.update({
      where: { id: row.subscriptionId },
      data: { quantity: { increment: Number(row.quantity) } },
    });
    return true;
  });
}
