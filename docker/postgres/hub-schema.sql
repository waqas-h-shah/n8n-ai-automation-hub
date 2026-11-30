CREATE SCHEMA IF NOT EXISTS hub;

CREATE TABLE IF NOT EXISTS hub.support_interactions (
  external_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  query TEXT NOT NULL,
  category TEXT,
  answer TEXT,
  confidence DOUBLE PRECISION,
  route TEXT NOT NULL,
  citations JSONB,
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hub.lead_triage (
  external_id TEXT PRIMARY KEY,
  email TEXT,
  company TEXT,
  tier TEXT NOT NULL,
  score DOUBLE PRECISION,
  rationale TEXT,
  enrichment JSONB,
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hub.document_extractions (
  external_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  document_type TEXT,
  parties JSONB,
  effective_date DATE,
  contract_value NUMERIC,
  currency TEXT,
  obligations JSONB,
  validation_route TEXT NOT NULL,
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hub.dead_letters (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  workflow_name TEXT NOT NULL,
  failed_node TEXT,
  error_message TEXT NOT NULL,
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hub.ai_run_log (
  idempotency_key TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  external_id TEXT,
  latency_ms INTEGER,
  route TEXT,
  fallback BOOLEAN NOT NULL DEFAULT FALSE,
  hallucination_flag BOOLEAN NOT NULL DEFAULT FALSE,
  confidence DOUBLE PRECISION,
  status TEXT NOT NULL,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ai_run_log_created_at_idx ON hub.ai_run_log (created_at DESC);

CREATE TABLE IF NOT EXISTS hub.eval_audits (
  idempotency_key TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  sample_size INTEGER NOT NULL,
  breached BOOLEAN NOT NULL,
  summary TEXT NOT NULL,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
