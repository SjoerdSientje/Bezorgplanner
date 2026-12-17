-- Garantie-status bij reparatie-orders (winkel / vervolg / aanmaken).
-- Per-regel vlag zit in reparatie_regels_json.onder_garantie.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS klant_heeft_garantie text;

COMMENT ON COLUMN orders.klant_heeft_garantie IS
  'ja | nee | onbekend — of de klant (deels) garantie heeft op deze reparatie.';
