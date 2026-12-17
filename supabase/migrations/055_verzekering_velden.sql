-- Verzekeringsvelden bij reparatie-orders (winkel / vervolg).

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS vergoeding_via_verzekering boolean;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS via_ons_verzekerd boolean;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS eigen_risico_bedrag numeric;
