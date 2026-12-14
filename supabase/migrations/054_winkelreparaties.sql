-- Winkelreparaties werkplaats: type reparatie_winkel + statusvelden.

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_type_check;
ALTER TABLE orders
  ADD CONSTRAINT orders_type_check
  CHECK (
    type IN (
      'verkoop',
      'reparatie_ophalen',
      'reparatie_terugbrengen',
      'reparatie_deur',
      'reparatie_winkel',
      'mp_winkel'
    )
  );

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS winkel_status text;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS winkel_wacht_reden text;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS terugbrengen_intentie text;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS eigen_risico_pct numeric;

-- Defaults / checks
UPDATE orders
SET winkel_status = 'nieuw'
WHERE winkel_status IS NULL
  AND source = 'reparatie'
  AND (
    type = 'reparatie_winkel'
    OR (
      type = 'reparatie_ophalen'
      AND status = 'opgehaald'
      AND ophalen_afgehandeld_via IS NULL
    )
  );

UPDATE orders
SET terugbrengen_intentie = 'onbekend'
WHERE terugbrengen_intentie IS NULL
  AND source = 'reparatie'
  AND (
    type = 'reparatie_winkel'
    OR (
      type = 'reparatie_ophalen'
      AND status = 'opgehaald'
      AND ophalen_afgehandeld_via IS NULL
    )
  );

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_winkel_status_check;
ALTER TABLE orders
  ADD CONSTRAINT orders_winkel_status_check
  CHECK (
    winkel_status IS NULL
    OR winkel_status IN ('nieuw', 'wachtend', 'claim_goedgekeurd', 'klaar')
  );

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_winkel_wacht_reden_check;
ALTER TABLE orders
  ADD CONSTRAINT orders_winkel_wacht_reden_check
  CHECK (
    winkel_wacht_reden IS NULL
    OR winkel_wacht_reden IN ('onderdeel', 'goedkeuring', 'schadeclaim')
  );

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_terugbrengen_intentie_check;
ALTER TABLE orders
  ADD CONSTRAINT orders_terugbrengen_intentie_check
  CHECK (
    terugbrengen_intentie IS NULL
    OR terugbrengen_intentie IN ('ja', 'nee', 'onbekend')
  );

CREATE INDEX IF NOT EXISTS idx_orders_winkelreparaties
  ON orders (owner_email, status, type)
  WHERE source = 'reparatie'
    AND (
      type = 'reparatie_winkel'
      OR (type = 'reparatie_ophalen' AND status = 'opgehaald')
    );

-- Contant afronden vanaf Winkelreparaties
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_ophalen_afgehandeld_via_check;
ALTER TABLE orders
  ADD CONSTRAINT orders_ophalen_afgehandeld_via_check
  CHECK (
    ophalen_afgehandeld_via IS NULL
    OR ophalen_afgehandeld_via IN (
      'terugbrengen',
      'winkelafhaal',
      'zonder_vervolg',
      'contant'
    )
  );
