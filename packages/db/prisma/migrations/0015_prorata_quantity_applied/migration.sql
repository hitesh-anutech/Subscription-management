-- Marks a Pro-rata row whose licences were already added to the subscription,
-- so re-syncing the same invoice cannot add them again.
ALTER TABLE "renewal_history" ADD COLUMN "quantity_applied_at" TIMESTAMPTZ;

-- Rows that were already paid (or overdue) have had their quantity applied.
UPDATE "renewal_history"
SET "quantity_applied_at" = now()
WHERE "business_type" = 'Pro-rata'
  AND ("renewal_status" = 'Paid' OR "zoho_invoice_status" IN ('paid', 'partially_paid', 'overdue'));
