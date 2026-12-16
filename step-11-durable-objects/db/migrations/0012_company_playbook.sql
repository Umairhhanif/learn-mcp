-- The company's own sales playbook, kept beside its settings so it gets the
-- same row-level security and per-company cache. The server renders these
-- values into the company-playbook skill as quoted data, never as
-- instructions, and the length checks keep that rendered text small.

ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS sales_targets text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS product_terms text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sign_off_steps text NOT NULL DEFAULT '';

ALTER TABLE company_settings
  ADD CONSTRAINT company_settings_playbook_lengths CHECK (
    length(sales_targets) <= 500
    AND length(product_terms) <= 2000
    AND length(sign_off_steps) <= 2000
  );
