-- Migration 0013: Optional Proforma Invoice step for Fresh Quick Quotes
--
-- A Fresh app quotation can now be pushed to Zoho Books as a Proforma Invoice
-- (a Zoho ESTIMATE) first, then converted into a Tax Invoice — instead of only
-- the existing direct-to-Tax-Invoice path. The Order History series records all
-- three documents: app quote number -> Zoho proforma -> Zoho tax invoice.
--
-- Field convention (unchanged for the direct path):
--   quick_quotes.zoho_estimate_id/_number  = final Zoho TAX INVOICE (legacy naming)
--   quick_quotes.zoho_proforma_id/_number  = intermediate Zoho ESTIMATE (new)

-- 1. New quote lifecycle stage: the Proforma (Estimate) exists but is not yet invoiced.
--    status is a native "QuoteStatus" enum — extend it (placed before Pushed_To_Zoho).
ALTER TYPE "QuoteStatus" ADD VALUE IF NOT EXISTS 'Proforma_Created' BEFORE 'Pushed_To_Zoho';

-- 2. quick_quotes — store the intermediate Zoho Estimate (proforma).
ALTER TABLE "quick_quotes"
  ADD COLUMN IF NOT EXISTS "zoho_proforma_id"     VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "zoho_proforma_number" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "proforma_created_at"  TIMESTAMPTZ;

-- 3. renewal_history — record the Zoho Proforma (Estimate) alongside the app
--    quote (quote_number) and the Tax Invoice (invoice_id) in a Fresh series.
ALTER TABLE "renewal_history"
  ADD COLUMN IF NOT EXISTS "proforma_id"     VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "proforma_number" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "proforma_date"   DATE;
