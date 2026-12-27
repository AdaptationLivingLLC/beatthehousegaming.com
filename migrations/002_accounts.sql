-- ============================================================
-- 002_accounts.sql — user accounts, sign-in identities, synced app
-- data, and a Postgres home for the membership projection.
--
-- Additive only: creates new tables, touches nothing from 001.
-- Passwords are stored as scrypt hashes (lib/security.js), never in
-- plain text. One-time links are stored as SHA-256 hashes.
-- ============================================================

CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  email             TEXT NOT NULL UNIQUE,
  password_hash     TEXT,
  email_verified_at TIMESTAMPTZ,
  role              TEXT NOT NULL DEFAULT 'user',
  session_version   INTEGER NOT NULL DEFAULT 1,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS user_identities (
  provider   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, subject)
);

CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL,
  payload    TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id, purpose);

CREATE TABLE IF NOT EXISTS user_memberships (
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, member_id)
);

CREATE SEQUENCE IF NOT EXISTS user_data_rev_seq;

CREATE TABLE IF NOT EXISTS user_data (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store      TEXT NOT NULL,
  uid        TEXT NOT NULL,
  mod        BIGINT NOT NULL,
  deleted    BOOLEAN NOT NULL DEFAULT FALSE,
  data       JSONB,
  rev        BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, store, uid)
);

CREATE INDEX IF NOT EXISTS idx_user_data_rev ON user_data(user_id, rev);

CREATE TABLE IF NOT EXISTS member_records (
  id         TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
