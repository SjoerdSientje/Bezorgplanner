-- Planning-kleuren: rood eruit, blauw + paars erbij.
UPDATE orders SET planning_kleur = NULL WHERE planning_kleur = 'rood';

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_planning_kleur_check;

ALTER TABLE orders
  ADD CONSTRAINT orders_planning_kleur_check
  CHECK (
    planning_kleur IS NULL
    OR planning_kleur IN ('groen', 'oranje', 'blauw', 'paars')
  );
