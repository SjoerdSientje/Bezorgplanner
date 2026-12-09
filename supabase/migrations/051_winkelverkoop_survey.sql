-- Enquête na winkelverkoop-facturen (Moneybird kenmerk = winkelverkoop).

CREATE TABLE IF NOT EXISTS winkelverkoop_surveys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  moneybird_invoice_id text NOT NULL,
  invoice_number text,
  reference text,
  customer_email text NOT NULL,
  customer_firstname text,
  customer_name text,
  products_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_price numeric,
  invoice_sent_at timestamptz NOT NULL,

  token text NOT NULL,
  email_scheduled_at timestamptz NOT NULL,
  email_sent_at timestamptz,
  reminder_scheduled_at timestamptz NOT NULL,
  reminder_sent_at timestamptz,

  completed_at timestamptz,
  answers_json jsonb,

  bronze_code text,
  bronze_code_valid_until timestamptz,
  shopify_discount_gid text,

  analytics_pushed_at timestamptz,
  analytics_push_error text,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT uq_winkelverkoop_surveys_invoice UNIQUE (moneybird_invoice_id),
  CONSTRAINT uq_winkelverkoop_surveys_token UNIQUE (token)
);

CREATE INDEX IF NOT EXISTS idx_winkelverkoop_surveys_email_due
  ON winkelverkoop_surveys (email_scheduled_at)
  WHERE email_sent_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_winkelverkoop_surveys_reminder_due
  ON winkelverkoop_surveys (reminder_scheduled_at)
  WHERE reminder_sent_at IS NULL AND completed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_winkelverkoop_surveys_bronze_code
  ON winkelverkoop_surveys (bronze_code)
  WHERE bronze_code IS NOT NULL;

DROP TRIGGER IF EXISTS winkelverkoop_surveys_updated_at ON winkelverkoop_surveys;
CREATE TRIGGER winkelverkoop_surveys_updated_at
  BEFORE UPDATE ON winkelverkoop_surveys
  FOR EACH ROW EXECUTE PROCEDURE set_updated_at();

ALTER TABLE winkelverkoop_surveys ENABLE ROW LEVEL SECURITY;
