CREATE TABLE IF NOT EXISTS pipeline_sweeps (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mode               TEXT NOT NULL,
  pipeline_engine    TEXT NOT NULL DEFAULT 'agentic',
  trigger_source     TEXT NOT NULL DEFAULT 'cron',
  edition_date       DATE NOT NULL,
  status             TEXT NOT NULL DEFAULT 'running',
  current_stage      TEXT NOT NULL DEFAULT 'collect',
  signals_collected  INT NOT NULL DEFAULT 0,
  clusters_selected  INT NOT NULL DEFAULT 0,
  candidates_created INT NOT NULL DEFAULT 0,
  auto_published     INT NOT NULL DEFAULT 0,
  x_reads_used       INT NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  result_summary     JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message      TEXT,
  started_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at       TIMESTAMPTZ
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_pipeline_sweeps_status_started
  ON pipeline_sweeps (status, started_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS editorial_runs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sweep_id            UUID REFERENCES pipeline_sweeps(id) ON DELETE SET NULL,
  trigger_kind        TEXT NOT NULL DEFAULT 'sweep',
  edition_date        DATE NOT NULL,
  cluster_hash        TEXT NOT NULL,
  candidate_id        UUID REFERENCES ingestion_candidates(id) ON DELETE SET NULL,
  is_shadow           BOOLEAN NOT NULL DEFAULT false,
  status              TEXT NOT NULL,
  current_stage       TEXT NOT NULL,
  revision_count      INT NOT NULL DEFAULT 0,
  editor_score        REAL,
  rubric_breakdown    JSONB NOT NULL DEFAULT '{}'::jsonb,
  fact_check_summary  JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_dossier    JSONB NOT NULL DEFAULT '{}'::jsonb,
  continuity_decision JSONB NOT NULL DEFAULT '{}'::jsonb,
  final_draft         JSONB,
  revision_history    JSONB NOT NULL DEFAULT '[]'::jsonb,
  stage_metrics       JSONB NOT NULL DEFAULT '{}'::jsonb,
  models_used         JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_input_tokens  INT NOT NULL DEFAULT 0,
  total_output_tokens INT NOT NULL DEFAULT 0,
  estimated_cost_usd  REAL NOT NULL DEFAULT 0,
  duration_ms         INT NOT NULL DEFAULT 0,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_editorial_runs_sweep
  ON editorial_runs (sweep_id, created_at DESC)
  WHERE sweep_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_editorial_runs_candidate
  ON editorial_runs (candidate_id, created_at DESC)
  WHERE candidate_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_editorial_runs_date_status
  ON editorial_runs (edition_date, status, created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS event_relations (
  event_id         UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  related_event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  relation_type    TEXT NOT NULL DEFAULT 'background',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, related_event_id),
  CHECK (event_id <> related_event_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_event_relations_related
  ON event_relations (related_event_id);
--> statement-breakpoint
ALTER TABLE events
  ADD COLUMN IF NOT EXISTS background_context TEXT;
--> statement-breakpoint
ALTER TABLE receipts
  ADD COLUMN IF NOT EXISTS conversation_id TEXT;
--> statement-breakpoint
ALTER TABLE ingestion_candidates
  ADD COLUMN IF NOT EXISTS editorial_run_id UUID REFERENCES editorial_runs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS editor_score REAL,
  ADD COLUMN IF NOT EXISTS quality_tier TEXT NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS continuity_proposal JSONB,
  ADD COLUMN IF NOT EXISTS verification_report JSONB,
  ADD COLUMN IF NOT EXISTS human_edit_metrics JSONB,
  ADD COLUMN IF NOT EXISTS dismiss_reason TEXT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_entities_handle_lower
  ON entities (LOWER(x_handle))
  WHERE x_handle IS NOT NULL;
