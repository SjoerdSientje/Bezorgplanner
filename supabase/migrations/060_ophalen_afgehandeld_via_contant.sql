-- Zorg dat 'contant' (cash afronden vanaf wachtkamer) in de check constraint zit.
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
