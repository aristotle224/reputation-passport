-- Migration 002: lifecycle flags & schema-agnostic attestations
-- Supports attestation revocations, disputes, and generic typed schemas
-- (e.g. SEP-10/SEP-24 anchor repayment, Soroban bounties, SCF grants, DeFi signals).

ALTER TABLE attestations
  ADD COLUMN IF NOT EXISTS disputed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS schemas (
  id              SERIAL PRIMARY KEY,
  schema_id       TEXT NOT NULL UNIQUE,
  creator_address TEXT NOT NULL,
  name            TEXT NOT NULL,
  revocable       BOOLEAN NOT NULL DEFAULT TRUE,
  ledger_sequence INTEGER NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS schema_attestations (
  id              SERIAL PRIMARY KEY,
  schema_id       TEXT NOT NULL,
  issuer_address  TEXT NOT NULL,
  subject_address TEXT NOT NULL,
  nonce           BIGINT NOT NULL,
  data_hash       TEXT NOT NULL,
  score           INTEGER NOT NULL CHECK (score >= 0 AND score <= 500),
  weight          INTEGER NOT NULL CHECK (weight > 0),
  timestamp       BIGINT NOT NULL,
  revoked         BOOLEAN NOT NULL DEFAULT FALSE,
  ledger_sequence INTEGER NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (schema_id, issuer_address, subject_address, nonce)
);

CREATE INDEX IF NOT EXISTS idx_schema_att_subject
  ON schema_attestations(subject_address);
CREATE INDEX IF NOT EXISTS idx_schema_att_schema
  ON schema_attestations(schema_id);
CREATE INDEX IF NOT EXISTS idx_schema_att_active
  ON schema_attestations(subject_address, schema_id) WHERE revoked = FALSE;
