-- Migration 0012: "Lead For" field + quote_sent email template placeholders
--
-- 1. leads.lead_for — free-text purpose of the lead/quote, surfaced as {{lead_for}}
--    in the quote email template.
ALTER TABLE "leads"
  ADD COLUMN IF NOT EXISTS "lead_for" VARCHAR(200);

-- 2. The quote email is now driven by the editable quote_sent template (cover message
--    + subject, placeholder-substituted at send time). Older installs seeded this row
--    with an HTML body and a shorter placeholder list; refresh it to the plain-text
--    cover format and expose the new {{lead_for}}, {{subtotal}}, {{tax_amount}}
--    placeholders. Only the system (organization_id IS NULL) template is touched.
UPDATE "email_templates"
SET
  "body_html" = 'Dear {{customer_name}},

Thank you for your interest. Please review your quotation {{quote_number}} below — valid until {{validity_date}}.',
  "available_placeholders" = '["customer_name","quote_number","validity_date","lead_for","subtotal","tax_amount","total_amount","sender_name","company_name"]'::jsonb
WHERE "template_key" = 'quote_sent' AND "organization_id" IS NULL;
