-- 001_init.sql : Hariat Navigation AI schema (PostgreSQL 16)
-- Run as hariat_owner; runtime uses least-privilege role hariat_app.

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT NOT NULL UNIQUE CHECK (char_length(username) BETWEEN 3 AND 40),
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 80),
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS preferences (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (key IN ('coffeeChain', 'avoidTolls', 'accessibilityNeed')),
  value TEXT NOT NULL CHECK (char_length(value) BETWEEN 1 AND 80),
  consent_given_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, key)
);

-- Short-lived opaque place refs (o1, m1, g1) scoped to one user; prevents invented IDs.
CREATE TABLE IF NOT EXISTS session_place_refs (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ref_id TEXT NOT NULL CHECK (ref_id ~ '^[a-z0-9_-]{2,24}$'),
  place_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('geocoding_v4', 'places_new', 'gps', 'fixture')),
  label TEXT NOT NULL,
  formatted_address TEXT,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  accessibility_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (accessibility_status IN ('accessible', 'limited', 'not_accessible', 'unknown')),
  untrusted_summary TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_session_place_refs_expires ON session_place_refs(expires_at);

CREATE TABLE IF NOT EXISTS trip_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  mode TEXT NOT NULL CHECK (mode IN ('ai', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('clarifying', 'ready', 'confirmed', 'cancelled', 'expired')),
  origin_ref TEXT,
  destination_ref TEXT,
  pending_queries_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  resolved_stops_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  candidate_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  active_preferences_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  pending_question TEXT,
  deadline_utc TIMESTAMPTZ,
  timezone TEXT NOT NULL DEFAULT 'America/St_Johns',
  preview_json JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trip_drafts_user_expires ON trip_drafts(user_id, expires_at);

CREATE TABLE IF NOT EXISTS trips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  draft_id UUID REFERENCES trip_drafts(id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'cancelled')),
  origin_label TEXT,
  origin_lat DOUBLE PRECISION,
  origin_lng DOUBLE PRECISION,
  destination_place_id TEXT,
  destination_label TEXT NOT NULL,
  destination_lat DOUBLE PRECISION,
  destination_lng DOUBLE PRECISION,
  deadline_utc TIMESTAMPTZ,
  timezone TEXT NOT NULL DEFAULT 'America/St_Johns',
  distance_m INTEGER NOT NULL CHECK (distance_m >= 0),
  drive_duration_s INTEGER NOT NULL CHECK (drive_duration_s >= 0),
  visit_duration_s INTEGER NOT NULL DEFAULT 0 CHECK (visit_duration_s >= 0),
  encoded_polyline TEXT,
  provider_mode TEXT NOT NULL CHECK (provider_mode IN ('live', 'fixture', 'mixed')),
  active_preferences_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  history_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trips_user_status ON trips(user_id, status);

CREATE TABLE IF NOT EXISTS trip_stops (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 1),
  place_ref TEXT,
  place_id TEXT,
  label TEXT NOT NULL,
  formatted_address TEXT,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  visit_minutes INTEGER NOT NULL DEFAULT 10 CHECK (visit_minutes BETWEEN 0 AND 180),
  accessibility_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (accessibility_status IN ('accessible', 'limited', 'not_accessible', 'unknown')),
  completed_at TIMESTAMPTZ,
  UNIQUE (trip_id, position)
);

CREATE TABLE IF NOT EXISTS saved_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 60),
  place_id TEXT,
  formatted_address TEXT NOT NULL,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_saved_addresses_user ON saved_addresses(user_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation TEXT NOT NULL,
  idem_key TEXT NOT NULL CHECK (char_length(idem_key) BETWEEN 8 AND 128),
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, operation, idem_key)
);

-- Strictly anonymized: no user_id, no coordinates, no raw prompts.
CREATE TABLE IF NOT EXISTS evaluation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('live', 'fixture', 'mixed')),
  prompt_version TEXT,
  tool_name TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'timeout', 'blocked', 'retry_recovered', 'error')),
  elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd NUMERIC(10,6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_eval_events_run_id ON evaluation_events(run_id);

-- Persistent daily quota guard across restarts.
CREATE TABLE IF NOT EXISTS api_usage_counters (
  usage_date DATE NOT NULL,
  service TEXT NOT NULL CHECK (service IN ('geocoding_v4', 'places_new', 'compute_routes', 'openai_responses')),
  call_count INTEGER NOT NULL DEFAULT 0 CHECK (call_count >= 0),
  PRIMARY KEY (usage_date, service)
);