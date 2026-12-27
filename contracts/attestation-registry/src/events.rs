/*!
Contract events for attestation-registry.

The indexer (`backend/src/indexer`) subscribes to these events by topic —
keep topic names stable and treat any change as a breaking change.
*/

use reputation_passport_shared::JobType;
use soroban_sdk::{contractevent, Address, BytesN, Env, Symbol};

// ── AttestationWritten ────────────────────────────────────────────────────────

/// Emitted on every successful `write_attestation` call.
/// The indexer depends on this event to mirror records into Postgres.
#[contractevent(topics = ["attestation_written"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationWritten {
    /// Worker address — indexed as a topic for efficient filtering.
    #[topic]
    pub subject: Address,
    /// The platform that issued this attestation.
    pub issuer: Address,
    /// Nonce assigned to this attestation (key component for direct lookup).
    pub nonce: u64,
    /// Normalized job type.
    pub job_type: JobType,
    /// Rating on the 0–500 scale.
    pub rating: u32,
    /// Job weight used in scoring.
    pub weight: u32,
    /// Ledger timestamp at write time.
    pub timestamp: u64,
}

// ── AttestationRevoked ────────────────────────────────────────────────────────

/// Emitted when an issuer revokes one of their attestations.
#[contractevent(topics = ["attestation_revoked"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRevoked {
    /// Worker address.
    #[topic]
    pub subject: Address,
    /// The issuer that is revoking.
    pub issuer: Address,
    /// Nonce of the revoked attestation.
    pub nonce: u64,
}

// ── Emit helpers ──────────────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
pub fn emit_written(
    env: &Env,
    issuer: &Address,
    subject: &Address,
    nonce: u64,
    job_type: &JobType,
    rating: u32,
    weight: u32,
    timestamp: u64,
) {
    AttestationWritten {
        subject: subject.clone(),
        issuer: issuer.clone(),
        nonce,
        job_type: job_type.clone(),
        rating,
        weight,
        timestamp,
    }
    .publish(env);
}

pub fn emit_revoked(env: &Env, issuer: &Address, subject: &Address, nonce: u64) {
    AttestationRevoked {
        subject: subject.clone(),
        issuer: issuer.clone(),
        nonce,
    }
    .publish(env);
}

// ── Schema registry events ────────────────────────────────────────────────────

/// Emitted when a new schema is registered in `attestation-registry`.
#[contractevent(topics = ["schema_registered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SchemaRegistered {
    #[topic]
    pub schema_id: BytesN<32>,
    pub creator: Address,
    pub name: Symbol,
    pub revocable: bool,
}

/// Emitted when a schema-typed attestation is written.
#[contractevent(topics = ["schema_att_written"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SchemaAttestationWritten {
    #[topic]
    pub subject: Address,
    pub schema_id: BytesN<32>,
    pub issuer: Address,
    pub nonce: u64,
    pub data_hash: BytesN<32>,
    pub score: u32,
    pub weight: u32,
    pub timestamp: u64,
}

/// Emitted when a schema-typed attestation is revoked.
#[contractevent(topics = ["schema_att_revoked"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SchemaAttestationRevoked {
    #[topic]
    pub subject: Address,
    pub schema_id: BytesN<32>,
    pub issuer: Address,
    pub nonce: u64,
}

pub fn emit_schema_registered(
    env: &Env,
    schema_id: &BytesN<32>,
    creator: &Address,
    name: &Symbol,
    revocable: bool,
) {
    SchemaRegistered {
        schema_id: schema_id.clone(),
        creator: creator.clone(),
        name: name.clone(),
        revocable,
    }
    .publish(env);
}

#[allow(clippy::too_many_arguments)]
pub fn emit_schema_written(
    env: &Env,
    schema_id: &BytesN<32>,
    issuer: &Address,
    subject: &Address,
    nonce: u64,
    data_hash: &BytesN<32>,
    score: u32,
    weight: u32,
    timestamp: u64,
) {
    SchemaAttestationWritten {
        subject: subject.clone(),
        schema_id: schema_id.clone(),
        issuer: issuer.clone(),
        nonce,
        data_hash: data_hash.clone(),
        score,
        weight,
        timestamp,
    }
    .publish(env);
}

pub fn emit_schema_revoked(
    env: &Env,
    schema_id: &BytesN<32>,
    issuer: &Address,
    subject: &Address,
    nonce: u64,
) {
    SchemaAttestationRevoked {
        subject: subject.clone(),
        schema_id: schema_id.clone(),
        issuer: issuer.clone(),
        nonce,
    }
    .publish(env);
}
