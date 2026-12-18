-- Terugbreng-orders die uit een ophaalrit komen → markeer als ophalen+terugbrengen
-- (fiets_ook_opgehaald), zodat type-labels in afgeronde reparaties / klantgeschiedenis kloppen.
UPDATE orders
SET fiets_ook_opgehaald = true
WHERE type = 'reparatie_terugbrengen'
  AND gekoppeld_ophalen_order_id IS NOT NULL
  AND COALESCE(fiets_ook_opgehaald, false) = false;

-- Productenkolom-prefix "Terugbrengen:" → "Ophalen + terugbrengen:" voor dezelfde set.
UPDATE orders
SET producten = regexp_replace(
  producten,
  '^Terugbrengen:',
  'Ophalen + terugbrengen:',
  'i'
)
WHERE type = 'reparatie_terugbrengen'
  AND gekoppeld_ophalen_order_id IS NOT NULL
  AND producten ~* '^Terugbrengen:';
