CREATE TABLE IF NOT EXISTS pipeline_locks (
  lock_key text PRIMARY KEY,
  owner_id text NOT NULL,
  locked_until timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS pipeline_usage_daily (
  usage_date date NOT NULL,
  provider text NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  items_billed integer NOT NULL DEFAULT 0,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  estimated_cost_usd real NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (usage_date, provider)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS pipeline_provider_state (
  provider text PRIMARY KEY,
  consecutive_failures integer NOT NULL DEFAULT 0,
  circuit_open_until timestamptz,
  last_failover_at timestamptz,
  last_manual_run_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
