-- Optionele toelichting als klant geen garantie heeft.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS garantie_niet_reden text;

COMMENT ON COLUMN orders.garantie_niet_reden IS
  'Optioneel: waarom de klant geen garantie heeft (alleen relevant bij klant_heeft_garantie=nee).';

-- Tweede factuur bij verzekering + eigen risico (klantfactuur).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS moneybird_eigen_risico_invoice_id text,
  ADD COLUMN IF NOT EXISTS link_factuur_eigen_risico text;

COMMENT ON COLUMN orders.moneybird_eigen_risico_invoice_id IS
  'Moneybird-id van de eigen-risico-factuur (naast moneybird_invoice_id = verzekeringsfactuur).';

COMMENT ON COLUMN orders.link_factuur_eigen_risico IS
  'Publieke PDF-URL van de eigen-risico-factuur.';
