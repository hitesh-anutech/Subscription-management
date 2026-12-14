-- Migration 0010: Add zoho_customer_meta and pdf_template to quick_quotes
-- zoho_customer_meta: snapshot of Zoho customer address at quote creation time
-- pdf_template: selected PDF layout template (e.g. 'classic', 'modern')
ALTER TABLE "quick_quotes"
  ADD COLUMN IF NOT EXISTS "zoho_customer_meta" JSONB,
  ADD COLUMN IF NOT EXISTS "pdf_template" VARCHAR(20);
