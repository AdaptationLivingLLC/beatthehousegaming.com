-- Each purchase has its own limits. A hold belongs to exactly one run.
CREATE TABLE IF NOT EXISTS ai_credits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  stripe_session_id TEXT NOT NULL UNIQUE,
  stripe_payment_intent TEXT UNIQUE,
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  budget_micros BIGINT NOT NULL DEFAULT 30000000 CHECK (budget_micros > 0),
  token_cap BIGINT NOT NULL DEFAULT 250000 CHECK (token_cap > 0),
  spent_micros BIGINT NOT NULL DEFAULT 0,
  reserved_micros BIGINT NOT NULL DEFAULT 0,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  tokens_reserved BIGINT NOT NULL DEFAULT 0,
  reservation_id TEXT,
  reserved_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','used_up','refunded')),
  source TEXT NOT NULL CHECK (source IN ('stripe','admin')),
  CHECK (spent_micros >= 0 AND reserved_micros >= 0 AND spent_micros + reserved_micros <= budget_micros),
  CHECK (tokens_used >= 0 AND tokens_reserved >= 0 AND tokens_used + tokens_reserved <= token_cap)
);
CREATE INDEX IF NOT EXISTS ai_credits_user ON ai_credits(user_id, purchased_at, id);

CREATE TABLE IF NOT EXISTS ai_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  credit_id TEXT NOT NULL REFERENCES ai_credits(id),
  prompt_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','done','failed')),
  reserved_micros BIGINT NOT NULL,
  reserved_tokens BIGINT NOT NULL,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cost_micros BIGINT NOT NULL DEFAULT 0,
  frame_count INTEGER NOT NULL CHECK (frame_count BETWEEN 0 AND 8),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  result_text TEXT,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS ai_runs_history ON ai_runs(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ai_runs_one_pending ON ai_runs(user_id) WHERE status = 'reserved';
