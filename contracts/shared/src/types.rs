use soroban_sdk::{contracttype, Address, Vec};

/// Soroban ledger TTL constants (~5s/ledger).
/// Threshold: ~1 day (17_280 ledgers). Extend to: ~30 days (518_400 ledgers).
pub const INSTANCE_TTL_THRESHOLD: u32 = 17_280;
pub const INSTANCE_TTL_EXTEND_TO: u32 = 518_400;
/// Persistent records: Threshold ~7 days (120_960), Extend to ~180 days (3_110_400).
pub const PERSISTENT_TTL_THRESHOLD: u32 = 120_960;
pub const PERSISTENT_TTL_EXTEND_TO: u32 = 3_110_400;

/// Multisig governance configuration for protocol admin operations.
///
/// When configured on a contract, `require_admin` enforces that all
/// listed `signers` authorize the call (and `threshold` is validated against
/// `signers.len()`). In Soroban, callers pass the exact `threshold` subset
/// or configure a k-of-n quorum of signers / Soroban smart-wallet multisig.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Governance {
    pub signers: Vec<Address>,
    pub threshold: u32,
}

/// Lifecycle status of a registered issuer (platform).
///
/// Transitions:
///
/// ```text
///  (not registered) ──register──> Active
///       Active       ──suspend──> Suspended
///     Suspended      ──reactivate──> Active
///       Active       ──delist──>  Delisted
///     Suspended      ──delist──>  Delisted
///   Delisted is terminal — no transition out via normal operations.
/// ```
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IssuerStatus {
    Active,
    Suspended,
    Delisted,
}

/// Normalized job-type taxonomy shared by the attestation-registry and the
/// off-chain scoring engine.  The full vocabulary is documented in
/// `docs/taxonomy.md`; this enum covers the initial set named in README.md.
///
/// Represented as a `contracttype` so it can be stored / returned in XDR
/// without stringly-typed `Symbol` comparisons throughout the contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum JobType {
    Delivery,
    Rideshare,
    FreelanceDev,
    /// Escape hatch for job types not yet in the taxonomy.  The `Symbol` is
    /// a short, platform-defined string (≤32 bytes) that the scoring engine
    /// can bucket into "other" until a formal taxonomy entry is created.
    Other,
}
