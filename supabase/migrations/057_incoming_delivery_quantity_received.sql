-- Deels ontvangen per productregel bij inkomende leveringen.

ALTER TABLE incoming_delivery_items
  ADD COLUMN IF NOT EXISTS quantity_received integer NOT NULL DEFAULT 0;

ALTER TABLE incoming_delivery_items
  DROP CONSTRAINT IF EXISTS incoming_delivery_items_quantity_received_check;

ALTER TABLE incoming_delivery_items
  ADD CONSTRAINT incoming_delivery_items_quantity_received_check
  CHECK (quantity_received >= 0 AND quantity_received <= quantity);

COMMENT ON COLUMN incoming_delivery_items.quantity_received IS
  'Aantal al afgestreept/ontvangen van deze regel; voorraad is al verhoogd.';
